// The VMs that the dashboard started from snapshots. Each has a process of its
// own, and ends with tinydock.
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

export class Copies extends EventEmitter {
  #copies = new Map();
  #next = 1;
  constructor(options = {}, program = fileURLToPath(new URL("./serve.mjs", import.meta.url))) {
    super();
    this.options = options;
    this.program = program;
  }

  list() { return [...this.#copies.values()].map(({ child, ...copy }) => copy); }

  start(dir) {
    const id = this.#next++, copy = { id, dir, state: "starting" };
    const child = copy.child = fork(this.program, [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    this.#copies.set(id, copy);
    child.on("message", message => { Object.assign(copy, message); this.emit("change"); });
    const ended = () => {
      if (!this.#copies.has(id) || copy.state === "ended") return;
      // One that was stopped here is gone. One that failed stays, with the reason.
      if (copy.state === "stopping") this.#copies.delete(id);
      else Object.assign(copy, { state: "ended", error: copy.error ?? "the VM ended" });
      this.emit("change");
    };
    child.on("error", error => { copy.error ??= error.message; ended(); });
    child.once("exit", ended);
    child.send({ dir, ...this.options }, () => {});
    this.emit("change");
  }

  // Also takes one that failed off the list.
  stop(id) {
    const copy = this.#copies.get(id);
    if (!copy) return;
    if (copy.state === "ended") this.#copies.delete(id);
    else { copy.state = "stopping"; if (copy.child.connected) copy.child.disconnect(); }
    this.emit("change");
  }

  close() {
    this.removeAllListeners();
    for (const { child } of this.#copies.values()) if (child.connected) child.disconnect();
  }
}
