// The emulator worker plus the guest agent job channel.
import { Worker } from "node:worker_threads";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { emulatorEngine, localBochs } from "./dist.mjs";

export class VM extends EventEmitter {
  constructor({ distDir, mem, cmdline, netUrl, disk, shareDir, bochsDir: bochs }) {
    super();
    // TINYDOCK_EMULATOR=bochs runs the open Bochs build (github.com/obegron/
    // tinydock-bochs) instead of Bellard's emulator; the launcher resolves its
    // directory with resolveBochs() and passes it as bochsDir.
    const engine = emulatorEngine();
    const bochsDir = bochs ?? (engine === "bochs" ? localBochs() : undefined);
    if (engine === "bochs" && !bochsDir) throw new Error("TINYDOCK_EMULATOR=bochs needs a tinydock-bochs build (resolveBochs)");
    this.opts = { distDir, cfg: "tinydock.cfg", mem, cmdline, netUrl, disk, shareDir, engine, bochsDir };
    this.jobs = new Map();
    this.ready = new Promise((resolve, reject) => {
      this._ready = resolve;
      this._rejectReady = reject;
    });
  }

  start(entry = new URL("./emulator-worker.mjs", import.meta.url)) {
    this.worker = new Worker(entry, {
      workerData: this.opts,
      // Workers load a file even when the caller uses --input-type=module.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    this.worker.on("message", (m) => this._onMessage(m));
    this.worker.on("error", (e) => { this.failure = e; });
    this.worker.on("exit", (code) => {
      this.failure ??= new Error(this.stopping ? "VM terminated" : `emulator exited unexpectedly (code ${code})`);
      this._rejectReady(this.failure);
      for (const job of this.jobs.values()) job.reject(this.failure);
      this.jobs.clear();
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
      case "saved":
        this.emit("saved", m.manifest);
        break;
      case "console":
        this.emit("console", Buffer.from(m.data));
        break;
      case "log":
        this.emit("log", m.msg);
        break;
      case "agent-hello":
        this.info = m.info;
        this._ready(m.info);
        break;
      case "agent-progress":
        this.jobs.get(m.id)?.onProgress?.(m.output);
        break;
      case "agent-done": {
        const j = this.jobs.get(m.id);
        if (j) {
          this.jobs.delete(m.id);
          j.resolve({ rc: m.rc, output: m.output });
        }
        break;
      }
      case "halt":
        this.emit("halt");
        break;
    }
  }

  write(data) {
    this.worker.postMessage({ type: "console", data });
  }

  resize(cols, rows) {
    this.worker.postMessage({ type: "resize", cols, rows });
  }

  // Expose a host file to the guest as http://tinydock.local/file/<id>.
  shareFile(path) {
    const id = randomUUID();
    this.worker.postMessage({ type: "file", id, path });
    return id;
  }

  unshareFile(id) {
    this.worker.postMessage({ type: "file", id, path: null });
  }

  // Run a shell script in the guest (as root) through the agent.
  run(script, { onProgress } = {}) {
    const id = randomUUID();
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

  terminate() {
    this.stopping = true;
    return this.worker?.terminate();
  }
}
