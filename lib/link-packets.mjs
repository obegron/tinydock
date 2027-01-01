// The packets of tinydock link. Each VM has the address 10.0.2.15 in a network of its
// own. For a link it gets a second one, by which the others know it, and which is put
// in place of the first on the way. So no VM has to know of this or to start again.
const number = address => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
const view = data => Buffer.from(data.buffer, data.byteOffset, data.length);
const TCP = 6, UDP = 17, ICMP = 1;
export const macOf = address => Buffer.from([2, 0, 0, 0, 0x78, number(address) & 255]);

// RFC 1624: a checksum after a part of the data has changed, two bytes each
function adjust(sum, before, after) {
  let value = ~sum & 0xffff;
  for (const [out, on] of [[before >>> 16, after >>> 16], [before & 0xffff, after & 0xffff]]) value += (~out & 0xffff) + on;
  while (value > 0xffff) value = (value & 0xffff) + (value >>> 16);
  return ~value & 0xffff;
}
function checksum(data, start = 0) {
  let sum = start;
  for (let i = 0; i < data.length; i += 2) sum += (data[i] << 8) | (data[i + 1] ?? 0);
  while (sum > 0xffff) sum = (sum & 0xffff) + Math.floor(sum / 65536);
  return ~sum & 0xffff;
}

// An IPv4 packet, without the Ethernet header. Undefined if it is broken.
export function parse(data) {
  if (data.length < 20 || data[0] >> 4 !== 4) return;
  const head = (data[0] & 15) * 4, size = data.readUInt16BE(2);
  if (head < 20 || size < head || size > data.length) return;
  const packet = { data: data.subarray(0, size), head, protocol: data[9], from: data.readUInt32BE(12), to: data.readUInt32BE(16), later: (data.readUInt16BE(6) & 0x1fff) !== 0 };
  const body = packet.data.subarray(head);
  // A first part without the whole TCP header would hide from the rules which port it opens,
  // and the second could replace it. No system makes such small ones (RFC 1858, 3128).
  if (packet.protocol === TCP && (packet.later ? (data.readUInt16BE(6) & 0x1fff) < 3 : body.length < 20)) return;
  if (packet.later) return packet;
  if (packet.protocol === TCP && body.length >= 20) Object.assign(packet, { fromPort: body.readUInt16BE(0), toPort: body.readUInt16BE(2), seq: body.readUInt32BE(4), ack: body.readUInt32BE(8), flags: body[13], payload: body.length - (body[12] >> 4) * 4 });
  else if (packet.protocol === UDP && body.length >= 8) Object.assign(packet, { fromPort: body.readUInt16BE(0), toPort: body.readUInt16BE(2) });
  else if (packet.protocol === ICMP && body.length >= 8) packet.icmp = body[0];
  return packet;
}

// Puts another address in place of one, in the packet itself. at: 12 for the sender,
// 16 for the receiver.
export function readdress(packet, at, address) {
  const { data, head, protocol, later } = packet, before = data.readUInt32BE(at), after = number(address);
  data.writeUInt32BE(after, at);
  data.writeUInt16BE(adjust(data.readUInt16BE(10), before, after), 10);
  const sum = protocol === TCP ? head + 16 : protocol === UDP ? head + 6 : 0;
  if (sum && !later && data.length >= sum + 2) {
    const old = data.readUInt16BE(sum);
    if (protocol === TCP || old) data.writeUInt16BE(adjust(old, before, after) || (protocol === UDP ? 0xffff : 0), sum);
  }
  // An error report quotes the packet that it is about, which went the other way. Its
  // checksums stay right, as the quoted header has one that changes along.
  if ([3, 11, 12].includes(packet.icmp) && data.length >= head + 28) {
    const quoted = data.subarray(head + 8), other = at === 12 ? 16 : 12;
    if (quoted.readUInt32BE(other) === before) {
      quoted.writeUInt32BE(after, other);
      quoted.writeUInt16BE(adjust(quoted.readUInt16BE(10), before, after), 10);
    }
  }
}

// A TCP packet that ends a connection. seq must be what the receiver waits for.
export function endOf({ from, to, fromPort, toPort, seq, ack }) {
  const data = Buffer.alloc(40);
  data[0] = 0x45; data[8] = 64; data[9] = TCP;
  data.writeUInt16BE(40, 2);
  data.writeUInt32BE(from, 12);
  data.writeUInt32BE(to, 16);
  data.writeUInt16BE(checksum(data.subarray(0, 20)), 10);
  data.writeUInt16BE(fromPort, 20);
  data.writeUInt16BE(toPort, 22);
  data.writeUInt32BE(seq, 24);
  data.writeUInt32BE(ack ?? 0, 28);
  data[32] = 0x50;
  data[33] = ack === undefined ? 4 : 0x14;
  data.writeUInt16BE(checksum(data.subarray(12), TCP + 20), 36);
  return data;
}
export const refusal = ({ from, to, fromPort, toPort, seq }) => endOf({ from: to, to: from, fromPort: toPort, toPort: fromPort, seq: 0, ack: (seq + 1) >>> 0 });
export const opens = ({ protocol, flags }) => protocol === TCP && flags !== undefined && (flags & 0x12) === 2;

// ---- in the emulator's thread ----------------------------------------------
function arpAnswer(frame, mac) {
  const answer = Buffer.alloc(42);
  frame.copy(answer, 0, 6, 12); mac.copy(answer, 6);
  answer.writeUInt16BE(0x806, 12);
  frame.copy(answer, 14, 14, 20);
  answer[21] = 2;
  mac.copy(answer, 22); frame.copy(answer, 28, 38, 42);
  frame.copy(answer, 32, 22, 32);
  return answer;
}

// The VM asks its usual DNS server, which does not know the names of other VMs.
function dnsAnswer(frame, packet, peers) {
  const query = packet.data.subarray(packet.head + 8);
  if (query.length < 17 || query[2] & 0xf8 || query.readUInt16BE(4) !== 1) return;
  const labels = [];
  let at = 12;
  while (at < query.length && query[at]) {
    if (query[at] > 63) return;
    labels.push(query.toString("latin1", at + 1, at + 1 + query[at]));
    at += query[at] + 1;
  }
  if (at + 5 > query.length) return;
  const peer = peers.find(({ name }) => name.toLowerCase() === labels.join(".").toLowerCase());
  if (!peer) return;
  const found = [1, 255].includes(query.readUInt16BE(at + 1)), record = Buffer.alloc(found ? 16 : 0);
  if (found) {
    record.writeUInt16BE(0xc00c, 0); record.writeUInt16BE(1, 2); record.writeUInt16BE(1, 4);
    record.writeUInt32BE(1, 6); // seconds
    record.writeUInt16BE(4, 10); record.writeUInt32BE(number(peer.address), 12);
  }
  const body = Buffer.concat([query.subarray(0, at + 5), record]);
  body.writeUInt16BE(0x8180 | (query.readUInt16BE(2) & 0x7900), 2);
  body.writeUInt16BE(found ? 1 : 0, 6); body.writeUInt32BE(0, 8);
  const answer = Buffer.alloc(42);
  frame.copy(answer, 0, 6, 12); frame.copy(answer, 6, 0, 6);
  answer.writeUInt16BE(0x800, 12);
  answer[14] = 0x45; answer[22] = 64; answer[23] = UDP;
  answer.writeUInt16BE(28 + body.length, 16);
  answer.writeUInt32BE(packet.to, 26); answer.writeUInt32BE(packet.from, 30);
  answer.writeUInt16BE(checksum(answer.subarray(14, 34)), 24);
  answer.writeUInt16BE(53, 34); answer.writeUInt16BE(packet.fromPort, 36);
  answer.writeUInt16BE(8 + body.length, 38); // no checksum, which IPv4 allows
  return Buffer.concat([answer, body]);
}

// What the VM sends. Undefined: it is not for a link, so for the relay. Else the
// answer for the VM, or the packet for another one. peers: [{ name, address }]
export function outgoing(data, peers) {
  const frame = view(data), type = frame.length >= 34 ? frame.readUInt16BE(12) : 0;
  if (type === 0x806 && frame.length >= 42 && frame.readUInt16BE(20) === 1) {
    const wanted = frame.readUInt32BE(38), peer = peers.find(({ address }) => number(address) === wanted);
    return peer && { answer: arpAnswer(frame, macOf(peer.address)) };
  }
  if (type !== 0x800) return;
  const peer = peers.find(({ address }) => macOf(address).equals(frame.subarray(0, 6)));
  if (!peer && !(frame[23] === UDP && peers.length)) return;
  const packet = parse(frame.subarray(14));
  if (peer) return packet?.to === number(peer.address) ? { packet: Uint8Array.from(packet.data) } : {};
  if (packet?.toPort !== 53) return;
  const answer = dnsAnswer(frame, packet, peers);
  return answer && { answer };
}

export function frameFor(packet, mac) {
  const from = view(packet).readUInt32BE(12);
  return Buffer.concat([mac, Buffer.from([2, 0, 0, 0, 0x78, from & 255, 8, 0]), packet]);
}
