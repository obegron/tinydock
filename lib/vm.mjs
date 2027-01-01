// The emulator worker plus the guest agent job channel.
import { resolveCompose } from "./compose.mjs";
import { zstdWorker } from "./snapshot/worker-end.mjs";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { ownPacket } from "./capture.mjs";
import { Links } from "./link.mjs";
import { checkEmulator, jitDriver, jitOption, jitPort, localBochs } from "./dist.mjs";

export class VM extends EventEmitter {
  // jit: true, or an object with options for the translator (see jit/driver.cjs
  // of tinydock-bochs). shareJit: use what other VMs of this process translated,
  // and the other way round. Such code is about 4% slower, so not for a single VM.
  constructor({ distDir, mem, cmdline, netUrl, disk, shareDir, bochsDir: bochs, jit, shareJit, kernelArgs, bootLog }) {
    super();
    // The launcher resolves Bochs online. Snapshots use the offline cache.
    checkEmulator();
    const bochsDir = bochs ?? localBochs();
    jit = jitOption(jit, bochsDir);
    this.opts = { distDir, cfg: "tinydock.cfg", mem, cmdline, netUrl, disk, shareDir, bochsDir, kernelArgs, bootLog,
      jit: jit ? { driver: jitDriver(bochsDir), options: jit === true ? {} : jit } : undefined };
    this.shareJit = shareJit;
    this.captures = new Set();
    this.links = new Links(this);
    this.ownPorts = new Set([2375]); // of connections that tinydock itself makes to the VM
    this.jobs = new Map();
    this.steps = new Map();
    this.fileReads = new Map();
    this.outputs = new Map();
    this.ready = new Promise((resolve, reject) => {
      this._ready = resolve;
      this._rejectReady = reject;
    });
  }

  start(entry = new URL("./emulator-worker.mjs", import.meta.url)) {
    const { jit } = this.opts, port = jit && this.shareJit && jitPort(jit.driver);
    this.worker = zstdWorker(entry, {
      workerData: { ...this.opts, clockOffset: this.clockOffset, capture: this.captures.size > 0, ...(port && { jit: { ...jit, options: { ...jit.options, port } } }) },
      transferList: port ? [port] : [],
      // Workers load a file even when the caller uses --input-type=module.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    if (this.size) this.worker.postMessage({ type: "resize", ...this.size });
    this.worker.on("message", (m) => this._onMessage(m));
    this.worker.on("error", (e) => { this.failure = e; });
    this.worker.on("exit", (code) => {
      this.failure ??= new Error(this.stopping ? "VM terminated" : `emulator exited unexpectedly (code ${code})`);
      this._rejectReady(this.failure);
      for (const job of this.jobs.values()) job.reject(this.failure);
      this.jobs.clear();
      for (const step of this.steps.values()) step.reject(this.failure);
      this.steps.clear();
      // Before boot, the launcher receives the failure through ready.
      if (this.info && !this.stopping) this.emit("error", this.failure);
      this.emit("exit", code);
    });
    return this;
  }

  _onMessage(m) {
    switch (m.type) {
      case "snapshot-phase":
        this.emit("snapshot-phase", m.phase, m.decode);
        break;
      case "kept":
        this.emit("kept", m.index);
        break;
      case "saved":
        this.emit("saved", m.manifest);
        break;
      case "packet": {
        const data = Buffer.from(m.data.buffer, m.data.byteOffset, m.data.length), own = ownPacket(data, this.ownPorts);
        for (const { onPacket, all } of this.captures) if (all || !own) onPacket({ time: m.time, data });
        break;
      }
      case "link-packet":
        this.links.leaves(m.data);
        break;
      case "console":
        this.#panic(Buffer.from(m.data).toString("latin1"));
        this.emit("console", Buffer.from(m.data));
        break;
      case "boot-log":
        this.#panic(m.line + "\n");
        this.emit("boot-log", m.line);
        break;
      case "log":
        this.emit("log", m.msg);
        break;
      case "agent-hello":
        this.info = m.info;
        if (m.info.data === "disk" && this.opts.disk) this.opts.disk.used = true; // see Disk in disk.mjs
        this._ready(m.info);
        break;
      case "compose":
        resolveCompose().then(path => ({ path }), error => ({ problem: error.message + (error.cause ? ` (${error.cause.message})` : "") }))
          .then(answer => this.worker?.postMessage({ type: "compose", ...answer }));
        break;
      case "file-read":
        this.fileReads.get(m.id)?.(m.end);
        break;
      case "agent-progress":
        this.jobs.get(m.id)?.onProgress?.(m.output);
        break;
      case "agent-output":
        this.outputs.get(m.id)?.(m.output);
        break;
      case "agent-done": {
        this.outputs.delete(m.id);
        const j = this.jobs.get(m.id);
        if (j) {
          this.jobs.delete(m.id);
          j.resolve({ rc: m.rc, output: m.output });
        }
        break;
      }
      case "checkpoint-done": {
        const step = this.steps.get(m.id);
        this.steps.delete(m.id);
        if (m.error) step?.reject(new Error(m.error)); else step?.resolve(m.result);
        break;
      }
      case "halt":
        // Nothing in it runs any more, so nothing would answer.
        this.failure ??= new Error(m.reboot ? "the VM has restarted itself, which ends it here. Start it again" : "the VM has switched itself off");
        this._rejectReady(this.failure);
        for (const job of this.jobs.values()) job.reject(this.failure);
        this.jobs.clear();
        this.emit("halt");
        break;
      case "jit":
        this.emit("jit", m.report);
        break;
    }
  }

  // A kernel that gives up while it starts would leave everyone waiting.
  #panic(text) {
    if (this.info) return;
    this.early = ((this.early ?? "") + text).slice(-4096);
    const why = /Kernel panic - not syncing: ([^\r\n]+)[\r\n]/.exec(this.early)?.[1];
    if (why) setTimeout(() => this._rejectReady(new Error(`the kernel stopped: ${why}`)), 300); // the rest of its report
  }

  // For tests and measurements: change options of the translator, and get its
  // counters (undefined with --no-jit).
  async jit(options = {}) {
    const report = once(this, "jit");
    this.worker.postMessage({ type: "jit", options });
    return (await report)[0];
  }

  // onPacket gets every packet that enters or leaves the VM, with the time. all: also
  // those of tinydock itself. Returns a function that ends it.
  watchPackets(onPacket, { all = false } = {}) {
    const one = { onPacket, all };
    const change = () => this.worker?.postMessage({ type: "capture", on: this.captures.size > 0 });
    this.captures.add(one);
    change();
    return () => { this.captures.delete(one); change(); };
  }

  write(data) {
    this.worker?.postMessage({ type: "console", data });
  }

  // A page can be open before the VM starts.
  resize(cols, rows) {
    this.size = { cols, rows };
    this.worker?.postMessage({ type: "resize", cols, rows });
  }

  // Expose a host file to the guest as http://tinydock.local/file/<id>.
  // onRead(end) reports how far the guest has read it.
  shareFile(path, onRead, id = randomUUID()) {
    if (onRead) this.fileReads.set(id, onRead);
    this.worker.postMessage({ type: "file", id, path });
    return id;
  }

  unshareFile(id) {
    this.fileReads.delete(id);
    this.worker.postMessage({ type: "file", id, path: null });
  }

  // Run a shell script in the guest (as root) through the agent.
  // onOutput gets new output about once a second while the script runs. The
  // result still holds all of it.
  run(script, { onProgress, onOutput } = {}) {
    const id = randomUUID();
    if (onOutput) {
      this.outputs.set(id, onOutput);
      script = `td_o=$(mktemp) && td_f=$(mktemp -u) && mkfifo "$td_f" && exec 4<>"$td_f" && rm "$td_f" || exit 1
( exec 4>&-
${script}
) > "$td_o" 2>&1 &
td_p=$!
( n=0; last=
  until [ "$last" ]; do
    read -t 1 -r last <&4
    size=$(stat -c %s "$td_o")
    if [ "$size" -gt "$n" ]; then tail -c "+$((n + 1))" "$td_o" | head -c $((size - n)) | tdio post 'agent/output?id=${id}' >/dev/null; n=$size; fi
  done ) &
td_w=$!
wait "$td_p"; td_rc=$?
echo end >&4; wait "$td_w"
exec 4>&-; cat "$td_o"; rm "$td_o"; exit "$td_rc"`;
    }
    if (onProgress) {
      script = `td_progress() { printf '%s' "\${1-}" | tdio post 'agent/progress?id=${id}' >/dev/null || true; }\n` + script;
    }
    return this.submit(id, `\n${script}\n`, onProgress);
  }

  submit(id, payload, onProgress) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ type: "agent-job", job: id + payload });
    });
  }

  // Remember the VM as it is now, and go back to that with revert(). The caller
  // closes connections to the VM before, and brings clock and network up to date after.
  // hold: the VM then stands still until release().
  checkpoint(name, undoFile, { hold = false } = {}) {
    if (this.paused) return Promise.reject(new Error("the VM is paused"));
    if (this.jobs.size || this.fileReads.size) return Promise.reject(new Error("the VM is still busy"));
    return this.#step({ type: "checkpoint", name, undoFile, hold });
  }

  release() { return this.#step({ type: "release" }); }
  forget(name) { return this.#step({ type: "forget", name }); }

  // Before revert(), for a VM that writes to a disk. It stands still afterwards. record: see disk-reset.mjs
  prepareReset(name, record) {
    if (this.paused) return Promise.reject(new Error("the VM is paused"));
    return this.#step({ type: "prepare-reset", name, record });
  }
  // The VM goes on as before.
  cancelReset() { return this.#step({ type: "cancel-reset" }); }

  // Before revert(), for VMs that talk to each other: takes this one off the
  // network, and waits up to patience ms until nothing of it is under way.
  leave(patience) {
    if (this.paused) return Promise.reject(new Error("the VM is paused"));
    this.#dropJobs();
    return this.#step({ type: "leave", patience });
  }

  revert(name) {
    if (this.paused) return Promise.reject(new Error("the VM is paused"));
    this.#dropJobs();
    return this.#step({ type: "revert", name }).then(result => { this.links.wentBack(); return result; });
  }

  // It stands still halfway, and must not write to its disk any more.
  async fail(error) {
    this.failure ??= error;
    await this.worker?.terminate();
  }

  #dropJobs() {
    // Their answers are from a time that is gone.
    const gone = Object.assign(new Error("the VM went back to its checkpoint"), { code: "ERR_VM_RESET" });
    for (const job of this.jobs.values()) job.reject(gone);
    this.jobs.clear();
    this.outputs.clear();
  }

  get shareDir() { return this.opts.shareDir ?? undefined; }
  // Answers the guest's questions about files. The mount is lib/shared-folder.mjs.
  async setShare(dir) {
    await this.#step({ type: "share", dir });
    this.opts.shareDir = dir;
  }

  // offset: how far the guest's clock is ahead of this computer's, in ms
  async setClock(offset) {
    if (this.paused) throw new Error("the VM is paused. Continue with tinydock resume");
    await this.#step({ type: "clock", offset });
    this.clockOffset = offset;
    const { rc, output } = await this.run("tdio clock");
    if (rc !== 0) throw new Error(`cannot set the clock: ${output}`);
  }

  // Stops the whole VM and its clock. A shutdown needs resume() first.
  async pause() { await this.#step({ type: "pause" }); this.paused = true; }
  async resume() { await this.#step({ type: "resume" }); this.paused = false; }

  #step(message) {
    if (this.failure) return Promise.reject(this.failure);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.steps.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id });
    });
  }

  terminate() {
    this.stopping = true;
    return this.worker?.terminate();
  }
}
