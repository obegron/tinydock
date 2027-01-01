import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { Line, lineText, wrongLine } from "../lib/link-line.mjs";
import { endOf, frameFor, macOf, outgoing, parse, readdress, refusal } from "../lib/link-packets.mjs";

const ip = address => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
const total = data => { let sum = 0; for (let i = 0; i < data.length; i += 2) sum += (data[i] << 8) | (data[i + 1] ?? 0); while (sum > 65535) sum = (sum & 65535) + (sum >>> 16); return sum; };
// 0xffff: a right checksum
function right(data) {
  const { head, protocol } = parse(data), pseudo = Buffer.concat([data.subarray(12, 20), Buffer.from([0, protocol, (data.length - head) >> 8, (data.length - head) & 255])]);
  assert.equal(total(data.subarray(0, head)), 0xffff, "header");
  assert.equal(total(Buffer.concat([protocol === 1 ? Buffer.alloc(0) : pseudo, data.subarray(head)])), 0xffff, "content");
}
const A = "10.0.2.101", B = "10.0.2.102", OWN = "10.0.2.15";
const tcp = (from, to, fromPort, toPort, flags = 2) => {
  const data = endOf({ from: ip(from), to: ip(to), fromPort, toPort, seq: 7, ack: 9 });
  const before = data.readUInt16BE(32), after = (before & 0xff00) | flags;
  let sum = (~data.readUInt16BE(36) & 0xffff) + (~before & 0xffff) + after;
  while (sum > 65535) sum = (sum & 65535) + (sum >>> 16);
  data.writeUInt16BE(after, 32); data.writeUInt16BE(~sum & 0xffff, 36);
  return data;
};
const udp = (from, to, fromPort, toPort) => { const data = tcp(from, to, fromPort, toPort).subarray(0, 28); data[9] = 17; data.writeUInt16BE(28, 2); return data; };

test("another address, and the checksums stay right", () => {
  const data = tcp(OWN, B, 40000, 80);
  right(data);
  readdress(parse(data), 12, A);
  right(data);
  assert.equal(parse(data).from, ip(A));
  right(refusal(parse(data)));
  // An error report quotes a packet that went the other way.
  const quoted = Buffer.concat([udp(A, B, 5, 6)]), report = Buffer.alloc(28 + quoted.length);
  tcp(B, A, 0, 0).copy(report, 0, 0, 20);
  report[9] = 1; report.writeUInt16BE(report.length, 2); report[20] = 3; report[21] = 3;
  quoted.copy(report, 28);
  readdress(parse(report), 16, OWN);
  assert.equal(parse(report).to, ip(OWN));
  assert.equal(report.readUInt32BE(28 + 12), ip(OWN));
  assert.equal(report.readUInt32BE(28 + 16), ip(B));
});

test("the VM finds the others by name and address", () => {
  const peers = [{ name: "datacenter", address: B }], own = Buffer.from([2, 1, 1, 1, 1, 1]);
  const arp = Buffer.alloc(42); own.copy(arp, 6); arp.writeUInt16BE(0x806, 12); arp.writeUInt16BE(1, 20); own.copy(arp, 22); arp.writeUInt32BE(ip(OWN), 28); arp.writeUInt32BE(ip(B), 38);
  const { answer } = outgoing(arp, peers);
  assert.deepEqual([answer.subarray(22, 28), answer.readUInt32BE(28), answer.readUInt16BE(20)], [macOf(B), ip(B), 2]);
  arp.writeUInt32BE(ip("10.0.2.2"), 38);
  assert.equal(outgoing(arp, peers), undefined, "the relay answers for others");

  const ask = (name, type) => {
    const query = Buffer.concat([Buffer.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...name.split(".").map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0, 0, type, 0, 1])]);
    const packet = Buffer.concat([udp(OWN, "1.1.1.1", 5000, 53), query]);
    packet.writeUInt16BE(packet.length, 2);
    return outgoing(Buffer.concat([macOf("10.0.2.2"), own, Buffer.from([8, 0]), packet]), peers)?.answer;
  };
  const found = ask("DataCenter", 1);
  assert.equal(found.readUInt32BE(found.length - 4), ip(B));
  assert.equal(ask("datacenter", 28).readUInt16BE(14 + 28 + 6), 0, "no IPv6 address, but the name exists");
  assert.equal(ask("example.com", 1), undefined);
  // Only to the other VM, not through it to the rest of the world
  assert.ok(outgoing(frameFor(tcp(B, B, 1, 2), macOf(B)), peers).packet);
  assert.deepEqual(outgoing(frameFor(tcp(B, "1.1.1.1", 1, 2), macOf(B)), peers), {});
});

test("a line lets through what it should", async () => {
  const passes = (line, data, way) => { let got = false; line.send(data, way, () => { got = true; }); return got; };
  const web = new Line({ ports: "80,8000-8010" });
  assert.equal(passes(web, tcp(A, B, 4000, 80), 0), true);
  assert.equal(passes(web, tcp(A, B, 4000, 8005), 0), true);
  assert.equal(passes(web, tcp(A, B, 4000, 22), 0), false);
  assert.equal(passes(web, tcp(B, A, 80, 4000, 0x12), 1), true, "the answer");
  assert.equal(passes(web, tcp(B, A, 4000, 80), 1), false, "the second cannot begin");
  assert.equal(passes(web, udp(B, A, 80, 4000), 1), false);
  assert.equal(passes(web, udp(A, B, 4000, 80), 0), true);
  assert.equal(passes(web, udp(B, A, 80, 4000), 1), true);
  assert.equal(passes(new Line({ cut: true }), tcp(A, B, 1, 2, 16), 0), false);
  assert.equal(passes(new Line({ loss: "100%" }), tcp(A, B, 1, 2), 0), false);
  // In parts, so that no rule sees which port it opens
  const part = (data, from, to, field) => { const one = Buffer.concat([data.subarray(0, 20), data.subarray(20 + from, 20 + to)]); one.writeUInt16BE(one.length, 2); one.writeUInt16BE(field, 6); return one; };
  const whole = Buffer.concat([tcp(A, B, 4000, 22), Buffer.alloc(40)]);
  whole.writeUInt16BE(whole.length, 2);
  for (const [from, to, field] of [[0, 8, 0x2000], [0, 16, 0x2000], [8, 60, 1], [16, 60, 2]]) assert.equal(passes(new Line({ loss: "0%" }), part(whole, from, to, field), 0), false, `${from}`);
  assert.equal(passes(web, part(whole, 0, 24, 0x2000), 0), false, "the port is closed");
  assert.equal(passes(web, part(whole, 24, 60, 3), 0), true);
  const slow = new Line({ network: "60ms", rate: "8kbit" }), begin = performance.now(), times = [];
  for (let i = 0; i < 3; i++) slow.send(tcp(A, B, 1, 2), 0, () => times.push(performance.now() - begin));
  await sleep(250);
  assert.equal(times.length, 3);
  for (const [i, time] of times.entries()) assert.ok(time > 28 + 40 * (i + 1) && time < 110 + 40 * (i + 1), `${time}`);
  for (const wrong of [{ ports: "0" }, { ports: "9-1" }, { back: "x" }, { loss: "5" }, { rate: "fast" }]) assert.ok(wrongLine(wrong));
  assert.equal(lineText("a", "b", { ports: "443" }), "a reaches port 443 in b, b reaches nothing in a");
});

test("two VMs over a link, and what a reset does", async () => {
  const { Links } = await import("../lib/link.mjs");
  const make = name => { const got = [], vm = { ownPorts: new Set([2375]), worker: { postMessage: m => { if (m.type === "link-packet") got.push(Buffer.from(m.data)); } } }, links = new Links(vm); links.name = name; links.ready({ ip: OWN, docker: true }); return { vm, links, got }; };
  const a = make("a"), b = make("b"), [left, right2] = [new PassThrough(), new PassThrough()];
  const end = (read, write) => Object.assign(new EventEmitter(), { on(event, f) { read.on(event, f); return this; }, write: data => write.write(data), destroy: () => { read.destroy(); write.destroy(); }, writableLength: 0 });
  a.links.accept(end(left, right2), { name: "b", address: B, own: A })();
  b.links.accept(end(right2, left), { name: "a", address: A, own: B })();
  a.links.leaves(tcp(OWN, B, 4000, 80));
  await sleep(5);
  assert.equal(b.got.length, 1);
  right(b.got[0]);
  assert.deepEqual([parse(b.got[0]).from, parse(b.got[0]).to], [ip(A), ip(OWN)]);
  b.links.leaves(tcp(OWN, A, 80, 4000, 0x12));
  await sleep(5);
  assert.equal(parse(a.got[0]).from, ip(B));
  // Docker's API is refused.
  a.links.leaves(tcp(OWN, B, 4001, 2375));
  await sleep(5);
  assert.equal(b.got.length, 1);
  assert.equal(parse(a.got[1]).flags, 0x14);
  const another = tcp(OWN, A, 443, 4002, 0x12);
  b.links.leaves(another);
  // a goes back alone: b's connection ends, with the number that b waits for.
  a.links.wentBack();
  await sleep(5);
  assert.deepEqual([parse(b.got[1]).flags, parse(b.got[1]).seq, parse(b.got[1]).toPort], [4, 9, 80]);
  right(b.got[1]);
  assert.equal(parse(b.got[2]).toPort, 443, "and all others");
  // It had received more than it had confirmed.
  const later = tcp(OWN, A, 80, 4000, 16);
  later.writeUInt32BE(20, 28);
  b.links.leaves(later);
  await sleep(130);
  assert.deepEqual([b.got.length, parse(b.got[3]).seq], [4, 20]);
  // Together: nothing passes meanwhile.
  a.links.hold({ on: 1 }); b.links.hold({ on: 1 });
  a.links.leaves(tcp(OWN, B, 4000, 80)); a.links.wentBack();
  await sleep(5);
  assert.equal(b.got.length, 4);
  a.links.hold({}); b.links.hold({});
  a.links.close();
  await sleep(5);
  assert.deepEqual([a.links.state().peers, b.links.state().peers], [[], []]);
});
