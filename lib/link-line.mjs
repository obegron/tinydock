// The line between two linked VMs: what may pass, how late and how fast. All of it is
// outside the VMs. One end holds it, for both directions.
import { opens, parse } from "./link-packets.mjs";

const QUEUE = 1000; // packets, as in a router: more are lost
const REMEMBER = 120000;

const TIME = /^\d+(\.\d+)?(ms|s)$/;
export const ms = text => parseFloat(text) * (text.endsWith("ms") ? 1 : 1000);
const list = text => /^(all|none)$/.test(text) || text.split(",").every(part => {
  const [, from, to = from] = /^(\d+)(?:-(\d+))?$/.exec(part) ?? [];
  return from && Number(from) >= 1 && Number(from) <= Number(to) && Number(to) <= 65535;
});

// Says what is wrong with the options, or nothing.
export function wrongLine({ network, loss, rate, ports, back }) {
  if (network !== undefined && !(TIME.test(network) && ms(network) <= 60000)) return "--network must be a time such as 200ms, at most 60s";
  if (loss !== undefined && !(/^\d+(\.\d+)?%$/.test(loss) && parseFloat(loss) <= 100)) return "--loss must be a share such as 5%";
  if (rate !== undefined && !/^[1-9]\d*(kbit|mbit)$/.test(rate)) return "--rate must be a speed such as 500kbit or 10mbit";
  if (ports !== undefined && !list(ports)) return "--ports takes ports such as 80,443,8000-8100, or all, or none";
  if (back !== undefined && !list(back)) return "--back takes ports such as 80,443,8000-8100, or all, or none";
}

function allows(text = "all") {
  if (text === "all") return () => true;
  const ranges = text === "none" ? [] : text.split(",").map(part => part.split("-").map(Number)).map(([from, to = from]) => [from, to]);
  return port => ranges.some(([from, to]) => port >= from && port <= to);
}

// options: as for the command, with cut. ports: what the first can reach in the
// second. back: the other way. Whoever opens only some ports means only these.
export class Line {
  constructor(options = {}) {
    this.options = options;
    const { network, loss, rate, ports, back = ports === undefined ? "all" : "none" } = options;
    this.back = back;
    this.delay = network ? ms(network) / 2 : 0; // each way, so an answer takes all of it
    this.loss = loss ? parseFloat(loss) / 100 : 0;
    this.bytesPerMs = rate ? parseInt(rate) * (rate.endsWith("mbit") ? 1e6 : 1e3) / 8000 : Infinity;
    this.sides = [ports ?? "all", back].map(text => ({ text, allows: allows(text), queue: [], free: 0, flows: new Map() }));
  }

  // way: 0 from the first to the second, 1 back
  #passes(data, way) {
    if (this.options.cut) return false;
    const side = this.sides[way], other = this.sides[1 - way], packet = parse(data);
    if (!packet) return false;
    if (side.text === "all" || packet.later) { if (packet.protocol !== 17 || packet.later) return true; }
    if (opens(packet)) return side.allows(packet.toPort);
    if (packet.protocol === 6) return true; // of a connection that was let through
    if (packet.protocol === 17) {
      const now = Date.now(), key = `${packet.fromPort} ${packet.toPort}`, answered = other.flows.get(`${packet.toPort} ${packet.fromPort}`);
      if (!side.allows(packet.toPort)) return answered !== undefined && now - answered < REMEMBER;
      side.flows.delete(key);
      side.flows.set(key, now);
      if (side.flows.size > 4096) side.flows.delete(side.flows.keys().next().value);
      return true;
    }
    if (packet.icmp === 8) return side.text !== "none";
    return packet.icmp !== undefined;
  }

  send(data, way, deliver) {
    if (!this.#passes(data, way) || (this.loss && Math.random() < this.loss)) return;
    const side = this.sides[way];
    if (!this.delay && this.bytesPerMs === Infinity) return deliver(data);
    if (side.queue.length >= QUEUE) return;
    const now = performance.now();
    side.free = Math.max(now, side.free) + data.length / this.bytesPerMs;
    side.queue.push({ at: side.free + this.delay, data, deliver });
    if (side.queue.length === 1) this.#wait(side);
  }
  #wait(side) {
    side.timer = setTimeout(() => {
      const now = performance.now();
      while (side.queue.length && side.queue[0].at <= now + 0.5) { const { data, deliver } = side.queue.shift(); deliver(data); }
      if (side.queue.length) this.#wait(side);
    }, Math.max(0, side.queue[0].at - performance.now()));
    side.timer.unref();
  }
  // What is on its way gets lost.
  clear() {
    for (const side of this.sides) { clearTimeout(side.timer); side.queue = []; side.free = 0; }
  }
}

const reach = text => text === "all" ? "everything" : text === "none" ? "nothing" : `port ${text.replaceAll(",", ", ")}`;
export function lineText(first, second, { network, loss, rate, cut, ports, back = ports === undefined ? "all" : "none" }) {
  if (cut) return "the line is cut";
  const parts = [network && `answers take ${network} longer`, loss && `${loss} of the packets get lost`, rate && `at most ${rate}`].filter(Boolean);
  if ((ports ?? "all") !== "all" || back !== "all") parts.push(`${first} reaches ${reach(ports ?? "all")} in ${second}`, `${second} reaches ${reach(back)} in ${first}`);
  return parts.length ? parts.join(", ") : "a normal line";
}
