// tinydock capture: the packets of a VM, seen from outside. They are taken where
// the emulated network card meets the relay, so nothing in the VM takes part or
// can notice. Packets between containers of one VM never come here: for those,
// --container runs tcpdump in the network of one container.
import { BlockList, isIP } from "node:net";
import { findContainer } from "./inspect.mjs";

export const GATEWAY = "10.0.2.2";

// The file format of tcpdump and Wireshark (pcap, microseconds, Ethernet)
export function pcapHeader() {
  const head = Buffer.alloc(24);
  head.writeUInt32LE(0xa1b2c3d4, 0);
  head.writeUInt16LE(2, 4);
  head.writeUInt16LE(4, 6);
  head.writeUInt32LE(262144, 16);
  head.writeUInt32LE(1, 20);
  return head;
}
export function pcapRecord({ time, data }) { // time: ms since 1970, with a fraction
  const head = Buffer.alloc(16), seconds = Math.floor(time / 1000);
  head.writeUInt32LE(seconds, 0);
  head.writeUInt32LE(Math.min(999999, Math.floor((time - seconds * 1000) * 1000)), 4);
  head.writeUInt32LE(data.length, 8);
  head.writeUInt32LE(data.length, 12);
  return Buffer.concat([head, data]);
}
export function pcapReader(onPacket, onStart) {
  let rest = Buffer.alloc(0), begun = false, cooked = false;
  return chunk => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    if (!begun) {
      if (rest.length < 24) return;
      begun = true;
      cooked = rest.readUInt32LE(20) === 276;
      onStart?.();
      rest = rest.subarray(24);
    }
    while (rest.length >= 16) {
      const end = 16 + rest.readUInt32LE(8);
      if (rest.length < end) return;
      onPacket({ time: rest.readUInt32LE(0) * 1000 + rest.readUInt32LE(4) / 1000, data: cooked ? ethernetFrame(rest.subarray(16, end)) : rest.subarray(16, end) });
      rest = rest.subarray(end);
    }
  };
}

// tcpdump -i any has a header of its own (LINUX_SLL2), as not every interface is an Ethernet.
// It has only the sender's address. The other one stays empty.
function ethernetFrame(data) {
  const head = Buffer.alloc(14);
  if (data[11] === 6) data.copy(head, 6, 12, 18);
  data.copy(head, 12, 0, 2);
  return Buffer.concat([head, data.subarray(20)]);
}

// Writes a pcap file to its output, of all interfaces of one container
export const captureScript = container => `${findContainer(container)}
pid=$(sed -n 1p /sys/fs/cgroup/docker/$id/cgroup.procs 2>/dev/null)
[ -n "$pid" ] || { echo "${container} is not running" >&2; exit 1; }
[ /proc/$pid/ns/net -ef /proc/1/ns/net ] && { echo "${container} uses the network of the VM. See tinydock capture without --container" >&2; exit 1; }
while [ -d /proc/$pid ] && [ -d /proc/$$ ]; do sleep 1; done >/dev/null 2>&1 </dev/null && kill $$ 2>/dev/null &
exec nsenter -n -t $pid tcpdump -i any -y LINUX_SLL2 -n -U --immediate-mode -s 262144 -w - 2>/dev/null`;

// A connection of tinydock itself: the Docker API and tinydock exec.
export function ownPacket(data, ports) {
  if (data.length < 38 || data.readUInt16BE(12) !== 0x800 || data[23] !== 6) return false;
  const at = 14 + (data[14] & 15) * 4;
  if (data.length < at + 4) return false;
  return ipv4(data, 26) === GATEWAY ? ports.has(data.readUInt16BE(at + 2)) : ipv4(data, 30) === GATEWAY && ports.has(data.readUInt16BE(at));
}

const DOCKER_DNS = "127.0.0.11"; // behind another port in each container
const ipv4 = (data, at) => `${data[at]}.${data[at + 1]}.${data[at + 2]}.${data[at + 3]}`;
const ipv6 = (data, at) => {
  const parts = Array.from({ length: 8 }, (_, i) => data.readUInt16BE(at + i * 2).toString(16)).join(":");
  return new URL(`http://[${parts}]`).hostname.slice(1, -1); // the short form
};

// Turns packets into what a person reads. Remembers the names that the VM looked up.
// names: those that are known already, by address
export function decoder(names = new Map()) {
  const decode = ({ time, data }) => {
    const packet = { time, bytes: data.length, protocol: "other", info: "" };
    try { ethernet(packet, data, names); } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      packet.info = "cut off";
    }
    for (const end of [packet.from, packet.to]) if (end && names.has(end.address)) end.name = names.get(end.address);
    return packet;
  };
  return decode;
}

function ethernet(packet, data, names) {
  const type = data.readUInt16BE(12);
  if (type === 0x806) {
    const from = ipv4(data, 28), to = ipv4(data, 38);
    Object.assign(packet, { protocol: "arp", from: { address: from }, to: { address: to }, info: data.readUInt16BE(20) === 1 ? `who has ${to}?` : `${from} is here` });
    return;
  }
  let protocol, at, end;
  if (type === 0x800) {
    protocol = data[23];
    at = 14 + (data[14] & 15) * 4;
    end = Math.min(data.length, 14 + data.readUInt16BE(16));
    Object.assign(packet, { from: { address: ipv4(data, 26) }, to: { address: ipv4(data, 30) } });
    if (data.readUInt16BE(20) & 0x1fff) { Object.assign(packet, { protocol: "ip", info: "a later part of a packet" }); return; }
  } else if (type === 0x86dd) {
    protocol = data[20];
    at = 54;
    end = Math.min(data.length, 54 + data.readUInt16BE(18));
    Object.assign(packet, { ip6: true, from: { address: ipv6(data, 22) }, to: { address: ipv6(data, 38) } });
  } else { packet.info = `type 0x${type.toString(16)}`; return; }
  if (protocol === 1 || protocol === 58) {
    const kind = data[at];
    Object.assign(packet, { protocol: "icmp", info: { 0: "ping answer", 3: "cannot be reached", 8: "ping", 11: "took too many hops", 128: "ping", 129: "ping answer", 133: "looks for a router", 134: "a router", 135: "who has this address?", 136: "this address is here" }[kind] ?? `type ${kind}` });
    return;
  }
  if (protocol !== 6 && protocol !== 17) { Object.assign(packet, { protocol: "ip", info: `protocol ${protocol}` }); return; }
  packet.from.port = data.readUInt16BE(at);
  packet.to.port = data.readUInt16BE(at + 2);
  let payload;
  if (protocol === 6) {
    packet.protocol = "tcp";
    const bits = data[at + 13];
    packet.flags = [[2, "SYN"], [16, "ACK"], [8, "PSH"], [1, "FIN"], [4, "RST"]].filter(([bit]) => bits & bit).map(([, name]) => name);
    payload = data.subarray(at + (data[at + 12] >> 4) * 4, end);
  } else {
    packet.protocol = "udp";
    payload = data.subarray(at + 8, end);
  }
  packet.length = payload.length;
  Object.defineProperty(packet, "payload", { value: payload });
  const ports = [packet.from.port, packet.to.port];
  packet.info = protocol === 17 && (ports.includes(53) || [packet.from.address, packet.to.address].includes(DOCKER_DNS)) ? dns(payload, names) : protocol === 17 && ports.includes(67) ? "asks for an address, or gets one" : protocol === 6 ? opening(payload) : "";
}

function opening(payload) {
  const line = /^(?:(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT) \S+ HTTP\/[\d.]+|HTTP\/[\d.]+ \d{3}[^\r\n]*)/.exec(payload.subarray(0, 2000).toString("latin1"));
  if (line) return line[0].slice(0, 200).replace(/[^\x20-\x7e]/g, "."); // no control characters for the terminal
  if (payload.length > 43 && payload[0] === 22 && payload[5] === 1) {
    const name = serverName(payload);
    return name ? `TLS for ${name}` : "TLS begins";
  }
  return "";
}

// The site's name in a TLS ClientHello, which is not encrypted
function serverName(data) {
  try {
    let at = 43;
    at += 1 + data[at];
    at += 2 + data.readUInt16BE(at);
    at += 1 + data[at];
    const end = at + 2 + data.readUInt16BE(at);
    for (at += 2; at + 4 <= end; at += 4 + data.readUInt16BE(at + 2)) {
      if (data.readUInt16BE(at) === 0) return printable(data.subarray(at + 9, at + 9 + data.readUInt16BE(at + 7)));
    }
  } catch (error) { if (!(error instanceof RangeError)) throw error; } // the rest is in the next packet
}

function dns(data, names) {
  const read = at => {
    const parts = [];
    let next;
    for (let jumps = 0; ;) {
      const size = data.readUInt8(at);
      if (size >= 192) {
        next ??= at + 2;
        if (++jumps > 20) return { name: "?", next };
        at = data.readUInt16BE(at) & 0x3fff;
      } else if (!size) return { name: parts.join("."), next: next ?? at + 1 };
      else { parts.push(printable(data.subarray(at + 1, at + 1 + size))); at += 1 + size; }
    }
  };
  const question = read(12), types = { 1: "A", 5: "CNAME", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 65: "HTTPS" };
  const type = data.readUInt16BE(question.next), what = `${question.name} ${types[type] ?? `type ${type}`}`;
  if (!(data[2] & 128)) return `asks for ${what}`;
  if ((data[3] & 15) === 3) return `${what}: no such name`;
  if (data[3] & 15) return `${what}: error ${data[3] & 15}`;
  const found = [];
  let at = question.next + 4;
  for (let i = data.readUInt16BE(6); i > 0; i--) {
    at = read(at).next;
    const kind = data.readUInt16BE(at), size = data.readUInt16BE(at + 8);
    at += 10;
    if (kind === 1 || kind === 28) {
      const address = kind === 1 ? ipv4(data, at) : ipv6(data, at);
      found.push(address);
      if (type === kind) names.set(address, question.name);
    }
    at += size;
  }
  return `${what}: ${found.join(", ") || "nothing"}`;
}

const printable = data => data.toString("latin1").replace(/[^\x20-\x7e]/g, ".");

const VM_ADDRESS = "10.0.2.15";
const place = ({ address, port, name }) => {
  const known = address === GATEWAY ? "this computer" : address === VM_ADDRESS ? "VM" : address === DOCKER_DNS ? "Docker's DNS" : name;
  return `${known ?? (address.includes(":") ? `[${address}]` : address)}${port === undefined ? "" : `:${port}`}${name && known === name ? ` (${address})` : ""}`;
};
export function packetText({ time, protocol, from, to, flags, length, info, bytes }) {
  const at = new Date(time), clock = `${at.toTimeString().slice(0, 8)}.${String(at.getMilliseconds()).padStart(3, "0")}`;
  return [clock, protocol.padEnd(5), from ? `${place(from)} > ${place(to)}` : "", flags?.join(" ") ?? "", length === undefined ? `${bytes} bytes` : length ? `${length} bytes` : "", info].filter(Boolean).join("  ");
}
export function packetJson({ time, payload, ...packet }, withData) {
  return JSON.stringify({ time: new Date(time).toISOString(), ...packet, ...(withData && packet.length ? { data: payload.toString("latin1") } : {}) });
}
// With tabs and line breaks as they are. No other control characters reach the terminal.
export const payloadText = ({ payload }) => payload.toString("utf8").replace(/\r\n/g, "\n").replace(/[^\t\n\x20-\x7e\xa0-\uffff]/g, ".").replace(/^/gm, "    ").trimEnd();

// The common part of tcpdump's language for filters. Returns test(packet).
export function packetFilter(text) {
  const tokens = text.replace(/&&/g, " and ").replace(/\|\|/g, " or ").replace(/!/g, " not ").match(/[()]|[^\s()]+/g) ?? [];
  if (!tokens.length) return () => true;
  let at = 0, last;
  const fail = found => { throw new Error(`${found === undefined ? "the filter ends too early" : `the filter does not know "${found}"`}. It knows host, net, port, portrange, each after src or dst if needed, and tcp, udp, icmp, arp, ip, ip6, and, or, not, ( ). For more, write a file with -w, and use tcpdump -r or Wireshark`); };
  const list = (next, word, join) => {
    const tests = [next()];
    while (tokens[at] === word) { at++; tests.push(next()); }
    return tests.length === 1 ? tests[0] : packet => tests[join](test => test(packet));
  };
  const either = () => list(both, "or", "some"), both = () => list(one, "and", "every");
  function one() {
    const token = tokens[at++];
    if (token === "not") { const test = one(); return packet => !test(packet); }
    if (token === "(") {
      const test = either();
      if (tokens[at++] !== ")") fail(tokens[at - 1]);
      return test;
    }
    if (["tcp", "udp", "icmp", "arp", "ip", "ip6"].includes(token)) {
      const test = token === "ip6" ? packet => !!packet.ip6 : token === "ip" ? packet => !packet.ip6 && !["arp", "other"].includes(packet.protocol) : packet => packet.protocol === token;
      if (!["src", "dst", "host", "net", "port", "portrange"].includes(tokens[at])) return test;
      const more = one();
      return packet => test(packet) && more(packet);
    }
    at--;
    let side, kind;
    if (token === "src" || token === "dst") { side = token; at++; }
    if (["host", "net", "port", "portrange"].includes(tokens[at])) kind = tokens[at++];
    else if (side) kind = "host";
    // As in tcpdump, "port 80 or 443" repeats what stood before.
    else if (last && token !== undefined && /^[\w.:/-]+$/.test(token) && /[\d.]/.test(token)) ({ side, kind } = last);
    else fail(token);
    last = { side, kind };
    const value = tokens[at++], match = matcher(kind, value, fail);
    return packet => (side !== "dst" && !!packet.from && match(packet.from)) || (side !== "src" && !!packet.to && match(packet.to));
  }
  const test = either();
  if (at < tokens.length) fail(tokens[at]);
  return test;
}

function matcher(kind, value, fail) {
  if (value === undefined || value === ")") fail(undefined);
  if (kind === "port" || kind === "portrange") {
    const [, low, high = low] = /^(\d+)(?:-(\d+))?$/.exec(value) ?? fail(value);
    return ({ port }) => port >= Number(low) && port <= Number(high);
  }
  if (kind === "net") {
    const [address, size = isIP(value) === 6 ? "128" : "32"] = value.split("/"), family = isIP(address);
    if (!family || !/^\d+$/.test(size) || Number(size) > (family === 4 ? 32 : 128)) fail(value);
    const block = new BlockList(), type = `ipv${family}`;
    block.addSubnet(address, Number(size), type);
    return end => isIP(end.address) === family && block.check(end.address, type);
  }
  const host = value.toLowerCase();
  return ({ address, name }) => address === host || name?.toLowerCase() === host;
}
