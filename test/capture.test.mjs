import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { decoder, ownPacket, packetFilter, packetJson, packetText, payloadText, pcapHeader, pcapReader, pcapRecord } from "../lib/capture.mjs";

const ip = text => Buffer.from(text.split(".").map(Number));
function frame({ from = "10.0.2.15", to = "93.184.216.34", source = 40000, port = 443, flags = 24, udp, data = "" }) {
  const payload = Buffer.from(data), head = Buffer.alloc(udp ? 8 : 20);
  head.writeUInt16BE(source, 0);
  head.writeUInt16BE(port, 2);
  if (!udp) { head[12] = 5 << 4; head[13] = flags; }
  const packet = Buffer.alloc(34);
  packet.writeUInt16BE(0x800, 12);
  packet[14] = 0x45;
  packet.writeUInt16BE(20 + head.length + payload.length, 16);
  packet[23] = udp ? 17 : 6;
  ip(from).copy(packet, 26);
  ip(to).copy(packet, 30);
  return Buffer.concat([packet, head, payload]);
}
const label = name => Buffer.concat([...name.split(".").map(part => Buffer.concat([Buffer.from([part.length]), Buffer.from(part)])), Buffer.from([0])]);
const answer = (name, address) => Buffer.concat([Buffer.from([0, 1, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]), label(name), Buffer.from([0, 1, 0, 1, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]), ip(address)]);

test("what a server sends cannot control the terminal, and may be cut off", () => {
  const decode = decoder(), text = packetText(decode({ time: 0, data: frame({ data: "HTTP/1.1 200 \x1b]0;title\x07\x9b31m\r\n\r\n" }) }));
  assert.match(text, /HTTP\/1\.1 200 \.\]0;title/);
  assert.doesNotMatch(text, /[\x00-\x1f\x7f-\x9f]/);
  const cut = decode({ time: 0, data: frame({ udp: true, port: 53, data: answer("a.example", "1.2.3.4").subarray(0, 20) }) });
  assert.equal(cut.info, "cut off");
  assert.equal(typeof payloadText(cut), "string");
  assert.equal(JSON.parse(packetJson(cut, true)).data.length, 20);
});

test("a file of packets survives being cut into pieces", () => {
  const packets = [{ time: 1766750000123.456, data: frame({}) }, { time: 1766750001000, data: frame({ data: "hello" }) }], seen = [];
  const file = Buffer.concat([pcapHeader(), ...packets.map(pcapRecord)]), read = pcapReader(packet => seen.push(packet));
  for (let i = 0; i < file.length; i += 7) read(file.subarray(i, i + 7));
  assert.equal(file.readUInt32LE(0), 0xa1b2c3d4);
  assert.deepEqual(seen.map(({ data }) => Buffer.from(data)), packets.map(({ data }) => data));
  assert.ok(Math.abs(seen[0].time - packets[0].time) < 0.002);
});

test("packets are shown with names, requests and content", () => {
  const decode = decoder(), show = options => packetText(decode({ time: 0, data: frame(options) })).slice(14);
  assert.match(show({ udp: true, from: "1.1.1.1", to: "10.0.2.15", source: 53, port: 5000, data: answer("example.com", "93.184.216.34") }), /example\.com A: 93\.184\.216\.34$/);
  assert.equal(show({ flags: 2 }), "tcp    VM:40000 > example.com:443 (93.184.216.34)  SYN");
  assert.match(show({ port: 80, data: "GET /x HTTP/1.1\r\nHost: a\r\n\r\n" }), /GET \/x HTTP\/1\.1$/);
  const packet = decode({ time: 0, data: frame({ data: "a\r\nb\x1b[31m" }) });
  assert.equal(payloadText(packet), "    a\n    b.[31m");
  assert.equal(JSON.parse(packetJson(packet, true)).data, "a\r\nb\x1b[31m");
  assert.equal(JSON.parse(packetJson(packet)).data, undefined);
});

test("broken packets are no error", () => {
  const whole = frame({ udp: true, port: 53, data: answer("example.com", "1.2.3.4") }), decode = decoder();
  for (let size = 0; size < whole.length; size++) packetText(decode({ time: 0, data: whole.subarray(0, size) }));
  const loop = Buffer.from([0, 1, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0, 0xc0, 12, 0, 1]);
  packetText(decode({ time: 0, data: frame({ udp: true, port: 53, data: loop }) }));
  for (let i = 0; i < 3000; i++) packetText(decode({ time: 0, data: Buffer.concat([whole.subarray(0, 14), Buffer.from(Array.from({ length: 60 }, () => Math.random() * 256))]) }));
});

test("filters work as in tcpdump", () => {
  const packet = decoder()({ time: 0, data: frame({ port: 5432, to: "192.168.1.20" }) });
  packet.to.name = "db.lan";
  for (const filter of ["", "tcp", "port 5432", "tcp port 5432", "dst port 5432", "host 192.168.1.20", "host DB.lan", "dst db.lan", "net 192.168.0.0/16", "not udp", "!udp && port 5432",
    "port 80 or 5432", "(udp or tcp) and portrange 5000-6000", "ip", "src host 10.0.2.15 and not port 80"]) assert.equal(packetFilter(filter)(packet), true, filter);
  for (const filter of ["udp", "port 80", "src port 5432", "host 1.1.1.1", "net 10.0.0.0/8 and udp", "ip6", "arp", "not tcp", "udp port 5432", "not (tcp and port 5432)"]) assert.equal(packetFilter(filter)(packet), false, filter);
  for (const filter of ["ether proto 5", "port", "port http", "tcp and", "(tcp", "tcp)", "net 1.2.3", "tcp[13] = 2"]) assert.throws(() => packetFilter(filter), /filter/, filter);
});

test("tinydock's own connections are recognized", () => {
  const ports = new Set([2375, 40123]);
  assert.equal(ownPacket(frame({ from: "10.0.2.2", to: "10.0.2.15", port: 2375 }), ports), true);
  assert.equal(ownPacket(frame({ from: "10.0.2.15", to: "10.0.2.2", source: 40123, port: 30000 }), ports), true);
  assert.equal(ownPacket(frame({ from: "10.0.2.2", to: "10.0.2.15", port: 8080 }), ports), false);
  assert.equal(ownPacket(frame({ port: 2375 }), ports), false);
  assert.equal(ownPacket(Buffer.alloc(20), ports), false);
});

test("the skill has a name and a description that agents accept", () => {
  const [, head, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(fs.readFileSync(new URL("../skills/tinydock/SKILL.md", import.meta.url), "utf8"));
  const [name, description] = head.split("\n");
  assert.equal(name, "name: tinydock");
  assert.match(description, /^description: [^:]{100,1024}$/); // a colon would need quotes in YAML
  assert.match(body, /tinydock guide/);
});

test("packets from all interfaces of a container become Ethernet, and Docker's DNS is known", () => {
  const ethernet = frame({ udp: true, port: 41234, from: "172.18.0.2", to: "127.0.0.11", data: answer("db", "172.18.0.3") }), cooked = Buffer.alloc(20);
  ethernet.copy(cooked, 0, 12, 14);
  cooked[11] = 6;
  ethernet.copy(cooked, 12, 6, 12);
  const head = pcapHeader(), seen = [];
  head.writeUInt32LE(276, 20);
  let started = 0;
  pcapReader(packet => seen.push(packet), () => { started++; })(Buffer.concat([head, pcapRecord({ time: 5, data: Buffer.concat([cooked, ethernet.subarray(14)]) })]));
  assert.equal(started, 1);
  assert.deepEqual(seen[0].data.subarray(6), ethernet.subarray(6));
  const names = new Map([[decoder()(seen[0]).from.address, "web"]]), text = packetText(decoder(names)(seen[0]));
  assert.match(text, /web:\d+ \([\d.]+\) > Docker's DNS:41234 .*db A: 172.18.0.3/);
});
