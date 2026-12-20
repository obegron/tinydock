import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { VM } from "../vm.mjs";
import { digest, wasmPin } from "./format.mjs";
import { emulatorEngine } from "../dist.mjs";
import { staging } from "./store.mjs";

// All restores verify the same pinned build in runtimeCompatibility. Check
// the actual bytes we compile too, in case the file changed after that check.
// Share the pending compilation across simultaneous restores.
let compiled;
function emulatorModule(distDir) {
  if (!compiled) {
    const [file, hash] = wasmPin(distDir);
    const bytes = fs.readFileSync(file);
    if (digest(bytes) !== hash) throw new Error(`Unsupported emulator build (${path.basename(file)})`);
    compiled = WebAssembly.compile(bytes).catch(error => {
      compiled = undefined;
      throw error;
    });
  }
  return compiled;
}

// A capture is terminal. External handles and queued jobs have no portable
// representation, so the caller must finish setup before entering capture.
export class SnapshotVM extends VM {
  phase = "new";
  files = new Set();

  constructor({ distDir, manifest, netUrl, restoreDir, packDigest, profileDecode }) {
    const { docker } = manifest;
    const mem = manifest.mem ?? (docker ? 1536 : 256);
    super({ distDir, mem, cmdline: docker ? "TD_AGENT=1 TD_PORTRANGE=20000-29999" : "TD_AGENT=1 NODOCKER=1", netUrl });
    Object.assign(this.opts, { packDigest, profileDecode, snapshot: restoreDir, restore: !!restoreDir, manifest: { ...manifest, mem } });
    this.once("exit", () => { this.phase = "stopped"; });
  }

  start() {
    if (this.phase !== "new") throw new Error("VM already started");
    this.phase = this.opts.restore ? "restoring" : "booting";
    const module = this.opts.restore && emulatorModule(this.opts.distDir);
    super.start(new URL(emulatorEngine() === "bochs" ? "./bochs.mjs" : "./jslinux.mjs", import.meta.url));
    const sent = module && module.then(module => this.worker.postMessage({ type: "emulator-module", module }));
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

  async resumeGuest(network) {
    if (!this.opts.restore || this.phase !== "ready" || !this.info.resumeAgent) return false;
    const { rc } = await this.submit(randomUUID(), network ? "N" : "C");
    return rc === 0;
  }

  shareFile(file) {
    if (this.phase !== "ready") throw new Error("VM is not ready");
    const id = super.shareFile(file);
    this.files.add(id);
    return id;
  }

  unshareFile(id) {
    this.files.delete(id);
    super.unshareFile(id);
  }

  async capture(destination, signal) {
    if (this.phase !== "ready" || this.jobs.size || this.files.size || this.opts.restore) {
      throw new Error("Capture requires an idle freshly booted VM");
    }
    signal?.throwIfAborted();
    const stage = staging(destination);
    this.phase = "capturing";
    try {
      const saved = once(this, "saved", { signal });
      this.worker.postMessage({ type: "save", dir: stage.dir, ip: this.info.ip || "" });
      const [manifest] = await saved;
      signal?.throwIfAborted();
      fs.writeFileSync(stage.dir + "/manifest.json", JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
      stage.commit();
      return manifest;
    } finally {
      await this.terminate();
      stage.cleanup();
    }
  }
}
