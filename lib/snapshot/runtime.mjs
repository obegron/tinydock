import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { VM } from "../vm.mjs";
import { digest, wasmPin } from "./format.mjs";
import { staging } from "./store.mjs";
import { endWorker } from "./worker-end.mjs";

// Keep one build hot. The manifest's emulator digest covers the entire
// build and is checked against local files before every restore.
let compiled;
function emulatorModule({ bochsDir, manifest }) {
  const key = manifest.emulator;
  if (compiled && compiled.key === key) return compiled.promise;
  const [file, hash] = wasmPin(bochsDir, key);
  const bytes = fs.readFileSync(file);
  if (digest(bytes) !== hash) throw new Error(`Unsupported emulator build (${path.basename(file)})`);
  const promise = WebAssembly.compile(bytes).catch(error => {
    // Another build may have started compiling while this one was pending.
    if (compiled?.promise === promise) compiled = undefined;
    throw error;
  });
  compiled = { key, promise };
  return promise;
}

// A capture is terminal. External handles and queued jobs have no portable
// representation, so the caller must finish setup before entering capture.
// Image imports leave old bytes in memory that is free again. Zeros in their place make a
// snapshot a fifth smaller. init_on_free=1 would do that too, but then the restored VM
// clears all that it frees for the rest of its life, which cost 4% of its speed.
// Most of it goes to pages of 2 MiB, which is a hundred times faster than the 4 KiB of a
// program. The kernel clears them for a file. dd then takes what is left between them as its
// buffer. If memory gets short, the kernel ends dd first, not a container.
const CLEAR = `free() { awk '/^MemFree:/ { print int($2 / 1024) }' /proc/meminfo; }
pages=/proc/sys/vm/nr_hugepages; had=$(cat $pages); dir=$(mktemp -d) || exit 0
n=$((($(free) - 96) / 2))
if [ "$n" -gt 0 ] && [ "$had" = 0 ] && mount -t hugetlbfs none $dir; then
  echo $n >$pages
  fallocate -l $(($(cat $pages) * 2))M $dir/zeros
fi
left=$(($(free) - 32))
[ "$left" -le 0 ] || sh -c "echo 1000 >/proc/self/oom_score_adj; exec dd if=/dev/zero of=/dev/null bs=\${left}M count=1"
rm -f $dir/zeros; umount $dir; echo $had >$pages; rmdir $dir`;

export class SnapshotVM extends VM {
  phase = "new";
  files = new Set();

  constructor({ distDir, manifest, netUrl, restoreDir, packDigest, profileDecode, disk, shareDir, jit, shareJit, keep, guestOptions = "TD_PORTRANGE=20000-29999" }) {
    const { docker } = manifest;
    const mem = manifest.mem ?? (docker ? 1536 : 256);
    const cmdline = docker ? "TD_AGENT=1 " + guestOptions : "TD_AGENT=1 NODOCKER=1";
    const setup = disk ? ` TD_DISK_SIZE=${disk.size}${disk.fresh ? " TD_DISK_NEW=1" : ""}` : "";
    super({ distDir, mem, cmdline: docker && !restoreDir ? cmdline + setup : cmdline, netUrl, disk: disk && Object.assign(disk, { virtio: true }), shareDir, jit, shareJit });
    Object.assign(this.opts, { packDigest, profileDecode, keep: keep?.data, snapshot: restoreDir, restore: !!restoreDir, manifest: { ...manifest, mem } });
    this.once("exit", () => { this.phase = "stopped"; keep?.release(); });
    if (keep) this.once("kept", index => keep.filled(index));
  }

  start() {
    if (this.phase !== "new") throw new Error("VM already started");
    this.phase = this.opts.restore ? "restoring" : "booting";
    const compilation = this.opts.restore && emulatorModule(this.opts);
    super.start(new URL("./bochs.mjs", import.meta.url));
    const sent = compilation && compilation.then(module => this.worker.postMessage({ type: "emulator-module", module }));
    this.ready = Promise.all([this.ready, sent]).then(([info]) => {
      this.phase = "ready";
      return info;
    });
    return this;
  }

  run(...args) {
    if (this.phase !== "ready") return Promise.reject(this.failure ?? new Error("VM is not ready"));
    return super.run(...args);
  }

  terminate() {
    if (!this.worker || !["restoring", "capturing"].includes(this.phase)) return super.terminate();
    this.stopping = true;
    return endWorker(this.worker);
  }

  // dns is the restoring host's resolv.conf. Guests captured before the
  // agent accepted it (resumeDns) still expect 8.8.8.8, so they take the
  // shell path, which writes the file.
  async resumeGuest(network, dns = "") {
    if (!this.opts.restore || this.phase !== "ready" || !this.info.resumeAgent) return false;
    if (network && dns && !this.info.resumeDns) return false;
    const { rc } = await this.submit(randomUUID(), network ? "N" + dns : "C");
    return rc === 0;
  }

  shareFile(file, onRead, name) {
    if (this.phase !== "ready") throw new Error("VM is not ready");
    const id = super.shareFile(file, onRead, name);
    this.files.add(id);
    return id;
  }

  unshareFile(id) {
    this.files.delete(id);
    super.unshareFile(id);
  }

  // finish(dir, manifest) can add files after the VM has stopped. It returns
  // the final manifest.
  async capture(destination, signal, finish) {
    // A restored VM with a disk of its own wrote to it, so it is a new state.
    const again = this.opts.disk && !this.opts.disk.overlay;
    if (this.phase !== "ready" || this.jobs.size || this.files.size || (this.opts.restore && !again)) {
      throw new Error("Capture requires an idle freshly booted VM");
    }
    signal?.throwIfAborted();
    // Without it the snapshot is only larger.
    if (this.opts.manifest.docker) await this.run(CLEAR).catch(() => {});
    signal?.throwIfAborted();
    const stage = staging(destination);
    this.phase = "capturing";
    try {
      const saved = once(this, "saved", { signal });
      // Only the initial poll carries the capability (resume=1, or 2 with DNS). Setup jobs and long
      // captures can advance the agent to a plain /agent/poll before save.
      this.worker.postMessage({ type: "save", dir: stage.dir, ip: this.info.ip || "",
        resumeAgent: this.info.resume === "2" ? 2 : this.info.resume === "1" });
      let [manifest] = await saved;
      signal?.throwIfAborted();
      if (finish) {
        await this.terminate();
        manifest = await finish(stage.dir, manifest);
      }
      fs.writeFileSync(stage.dir + "/manifest.json", JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
      stage.commit();
      return manifest;
    } finally {
      await this.terminate();
      stage.cleanup();
    }
  }
}
