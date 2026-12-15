// The emulator worker plus the guest agent job channel.
import { Worker } from "node:worker_threads";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";

export class VM extends EventEmitter {
  constructor({ distDir, mem, cmdline, netUrl, disk, shareDir }) {
    super();
    this.opts = { distDir, cfg: "tinydock.cfg", mem, cmdline, netUrl, disk, shareDir };
    this.jobs = new Map();
    this.ready = new Promise((resolve) => (this._ready = resolve));
  }

  start() {
    this.worker = new Worker(new URL("./emulator-worker.mjs", import.meta.url), {
      workerData: this.opts,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    this.worker.on("message", (m) => this._onMessage(m));
    this.worker.on("error", (e) => this.emit("error", e));
    this.worker.on("exit", (code) => this.emit("exit", code));
    return this;
  }

  _onMessage(m) {
    switch (m.type) {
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
      case "disk-closed":
        this._diskClosed?.();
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
    return new Promise((resolve) => {
      this.jobs.set(id, { resolve, onProgress });
      this.worker.postMessage({ type: "agent-job", job: `${id}\n${script}\n` });
    });
  }

  closeDisk() {
    return new Promise((resolve) => {
      this._diskClosed = resolve;
      this.worker.postMessage({ type: "close-disk" });
    });
  }

  terminate() {
    return this.worker?.terminate();
  }
}
