// Testcontainers asks a container without a break whether its port is open: three
// programs at once, and again 0.1 s after they have failed. That takes half of a
// VM's only CPU from the server that is starting. So a command that has just failed
// in a container several times runs again only after a pause, up to 2 s, depending
// on how long it took. It is late then, but nothing about it changes.
import { setTimeout as sleep } from "node:timers/promises";

const LONGEST = 2000, MOST = 1000;

export class Polling {
  constructor({ now = () => performance.now(), wait = sleep } = {}) {
    Object.assign(this, { now, wait, commands: new Map(), execs: new Map() });
  }

  // Before a command is created. body: of the request.
  async before(container, body) {
    const key = this.#key(container, body), last = key && this.commands.get(key);
    if (!last || last.failed < 2) return;
    const left = last.end + Math.min(LONGEST, 3 * last.took) - this.now();
    if (left > 0) await this.wait(left);
  }

  created(container, body, id) {
    const key = id && this.#key(container, body);
    if (key) this.#keep(this.execs, id, { key, begin: this.now() });
  }

  // Whoever wants to know how a command has ended asks Docker for its state.
  inspected(id, { Running, ExitCode } = {}) {
    const exec = this.execs.get(id);
    if (!exec || Running !== false || !Number.isInteger(ExitCode)) return;
    this.execs.delete(id);
    if (ExitCode === 0) return this.commands.delete(exec.key);
    const end = this.now(), last = this.commands.get(exec.key);
    // After a longer time it is not the same wait any more.
    const failed = last && exec.begin - last.end < 2 * LONGEST ? last.failed + 1 : 1;
    this.#keep(this.commands, exec.key, { failed, end, took: end - exec.begin });
  }

  #key(container, body) {
    try { return JSON.stringify([container, JSON.parse(body).Cmd]); } catch {} // Docker says what is wrong with it.
  }

  #keep(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MOST) map.delete(map.keys().next().value);
  }
}
