// The links of one VM to others, for tinydock link. The packets go from one tinydock to
// the other through its socket, and not through the relays, so each VM keeps its own
// rules for the internet, and can stop or go back on its own.
import { request, running } from "./registry.mjs";
import { endOf, opens, parse, readdress, refusal } from "./link-packets.mjs";
import { Line, wrongLine } from "./link-line.mjs";

const FULL = 8 * 2 ** 20; // bytes that wait for the other tinydock: more are lost
const HOLD = 60000;
const WENT_BACK = Buffer.alloc(2); // in place of a packet: the VM there is in an earlier state

export class Links {
  constructor(vm) { Object.assign(this, { vm, peers: new Map(), groups: new Map(), saved: new Map(), held: false }); }
  // When the VM is ready. docker: whether 2375 is its Docker API, which has no password.
  ready({ ip, docker }) { Object.assign(this, { ip, docker }); }

  state() {
    return { ready: !!this.ip, address: this.address, groups: Object.fromEntries(this.groups), last: this.last,
      peers: [...this.peers.values()].map(({ name, address, line, first }) => ({ name, address, ...(line && { first, options: line.options }) })) };
  }
  #check() {
    if (!this.ip) throw new Error(`${this.name} is still starting`);
    if (!this.ip.startsWith("10.0.2.")) throw new Error(`${this.name} has the address ${this.ip}. Links need one of the usual network, 10.0.2.x`);
  }
  #address(own) {
    if (this.address && this.address !== own) throw new Error("the address has changed meanwhile. Try again");
    this.address = own;
  }
  #changed() { this.vm.worker?.postMessage({ type: "links", peers: [...this.peers.values()].map(({ name, address }) => ({ name, address })) }); }

  // For register(). peer: the other VM. own, address: how each is known to the other.
  // first: which of them the options begin with.
  async set({ peer: name, own, address, first, off, ...options }) {
    if (options.cut) options.cut = true;
    this.#check();
    const wrong = wrongLine(options);
    if (wrong) throw new Error(wrong);
    let peer = this.peers.get(name);
    if (off) { peer?.stream.destroy(); this.#drop(peer); return {}; }
    if (peer && !peer.line) throw new Error(`the other end has the line. Try again`);
    if (!peer) {
      const entry = (await running()).find(one => one.name === name);
      if (!entry) throw new Error(`${name} does not run`);
      this.#address(own);
      const stream = await request(entry, "/link?" + new URLSearchParams({ name: this.name, address: own, own: address }), { upgrade: true });
      peer = this.#add({ name, address, stream });
    }
    peer.line?.clear();
    Object.assign(peer, { line: new Line(options), first });
    return {};
  }
  // The other tinydock asks.
  accept(stream, { name, address, own }) {
    this.#check();
    if (this.peers.has(name)) throw new Error("they are linked already");
    this.#address(own);
    return () => this.#add({ name, address, stream });
  }

  #add(peer) {
    peer.flows = new Map(); // "own port, other port" -> what the VM waits for next in this connection
    this.peers.set(peer.name, peer);
    let rest = Buffer.alloc(0);
    peer.stream.on("data", data => {
      rest = rest.length ? Buffer.concat([rest, data]) : data;
      let at = 0;
      while (rest.length >= at + 2 && rest.length >= at + 2 + rest.readUInt16BE(at)) {
        const end = at + 2 + rest.readUInt16BE(at), packet = Buffer.from(rest.subarray(at + 2, end));
        at = end;
        if (!packet.length) { this.#otherWentBack(peer); continue; }
        if (peer.line) peer.line.send(packet, peer.first === this.name ? 1 : 0, data => this.#arrives(peer, data));
        else this.#arrives(peer, packet);
      }
      rest = rest.subarray(at);
    }).on("error", () => {}).on("close", () => this.#drop(peer)).on("end", () => peer.stream.destroy());
    this.#changed();
    return peer;
  }
  #drop(peer) {
    if (!peer || this.peers.get(peer.name) !== peer) return;
    this.peers.delete(peer.name);
    peer.line?.clear();
    this.#changed();
  }

  // From the VM
  leaves(data) {
    const packet = parse(Buffer.from(data.buffer, data.byteOffset, data.length));
    if (!packet || packet.data.readUInt32BE(12) !== ipNumber(this.ip)) return;
    const peer = [...this.peers.values()].find(({ address }) => ipNumber(address) === packet.to);
    if (!peer) return;
    readdress(packet, 12, this.address);
    if (packet.protocol === 6 && packet.flags !== undefined) {
      const key = `${packet.fromPort} ${packet.toPort}`;
      peer.flows.delete(key);
      if (packet.flags & 16 && !(packet.flags & 4)) {
        peer.flows.set(key, packet.ack);
        if (peer.flows.size > 4096) peer.flows.delete(peer.flows.keys().next().value);
      }
    }
    this.#send(peer, packet.data);
  }
  #send(peer, data) {
    if (this.held) return;
    const write = data => {
      if (this.held || peer.stream.destroyed || peer.stream.writableLength > FULL) return;
      const head = Buffer.alloc(2);
      head.writeUInt16BE(data.length);
      peer.stream.write(Buffer.concat([head, data]));
    };
    if (peer.line) peer.line.send(data, peer.first === this.name ? 0 : 1, write); else write(data);
  }
  // For the VM
  #arrives(peer, data) {
    const packet = parse(data);
    if (!packet || this.held || this.vm.paused || packet.from !== ipNumber(peer.address) || packet.to !== ipNumber(this.address)) return;
    // What tinydock itself uses in the VM is not for others: Docker's API has no password.
    if (opens(packet) && this.vm.ownPorts.has(packet.toPort) && (this.docker || packet.toPort !== 2375)) return this.#send(peer, refusal(packet));
    this.#receive(packet);
  }
  #receive(packet) {
    readdress(packet, 16, this.ip);
    this.vm.worker?.postMessage({ type: "link-packet", data: Uint8Array.from(packet.data) });
  }

  // The VM has gone back to a checkpoint. The others would wait for connections that
  // it does not know any more. When all go back together, their connections do too.
  wentBack() {
    for (const peer of this.peers.values()) {
      peer.line?.clear();
      if (this.held) continue;
      peer.flows.clear();
      if (!peer.line?.options.cut && !peer.stream.destroyed) peer.stream.write(WENT_BACK);
    }
  }
  // Ends the connections of this VM to the other. The number must be exact, and only
  // this side knows it. The VM can have received something that it has not yet confirmed.
  #otherWentBack(peer) {
    peer.line?.clear();
    if (this.held || peer.line?.options.cut) return;
    const ended = new Map(peer.flows);
    const end = flows => {
      for (const [key, seq] of flows) {
        const [toPort, fromPort] = key.split(" ").map(Number);
        this.#receive(parse(endOf({ from: ipNumber(peer.address), to: ipNumber(this.address), fromPort, toPort, seq })));
      }
    };
    end(ended);
    setTimeout(() => end([...peer.flows].filter(([key, seq]) => ended.has(key) && ended.get(key) !== seq)), 100).unref();
  }
  // While several make a checkpoint, nothing passes. What gets lost is sent again, so
  // together they are in a state that could have been.
  hold({ on }) {
    clearTimeout(this.timer);
    this.held = !!on;
    if (this.held) {
      for (const { line } of this.peers.values()) line?.clear();
      this.timer = setTimeout(() => { this.held = false; }, HOLD).unref();
    }
    return {};
  }
  // Checkpoints that several made together, with what was open between them then
  made(name = "", group) {
    this.forget(name);
    if (!group) return;
    this.groups.set(name, group);
    this.saved.set(name, new Map([...this.peers].map(([other, { flows }]) => [other, new Map(flows)])));
    this.last = name;
  }
  forget(name) { this.groups.delete(name); this.saved.delete(name); }
  returned(name = "") {
    if (this.held) for (const [other, flows] of this.saved.get(name) ?? []) if (this.peers.has(other)) this.peers.get(other).flows = new Map(flows);
  }
  close() { for (const { stream } of this.peers.values()) stream.destroy(); }
}
const ipNumber = address => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
