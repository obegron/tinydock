import net from "node:net";
import dgram from "node:dgram";
import { once } from "node:events";

export function parsePorts(specs) {
  const ports = new Map();
  const hosts = new Set();
  for (const spec of specs) {
    const match = /^(\d{1,5}):(\d{1,5})$/.exec(spec);
    const host = Number(match?.[1]), guest = Number(match?.[2]);
    if (!match || !host || !guest || host > 65535 || guest > 65535) {
      throw new Error(`Invalid -p ${spec}. Expected HOST:VM with ports from 1 to 65535`);
    }
    if (ports.has(guest) || hosts.has(host)) throw new Error(`Duplicate port mapping: ${spec}`);
    ports.set(guest, host);
    hosts.add(host);
  }
  return ports;
}

// The relay acknowledges rule creation before its listener has bound.
async function checkBind(port, proto) {
  const socket = proto === "tcp" ? net.createServer() : dgram.createSocket("udp4");
  if (proto === "tcp") socket.listen(port, "127.0.0.1");
  else socket.bind(port, "127.0.0.1");
  try {
    await once(socket, "listening");
  } finally {
    if (proto === "udp" || socket.listening) await new Promise(resolve => socket.close(resolve));
  }
}

export async function checkPorts(ports, containers) {
  const missing = new Set(ports.keys());
  const targets = new Map();
  for (const container of containers) {
    for (const { PublicPort: guest, Type: proto } of container.Ports || []) {
      if (!guest || !["tcp", "udp"].includes(proto)) continue;
      missing.delete(guest);
      const host = ports.get(guest) ?? guest;
      const key = `${host}/${proto}`;
      if (targets.has(key) && targets.get(key) !== guest) {
        throw new Error(`Host port ${key} conflicts with another published port`);
      }
      targets.set(key, guest);
    }
  }
  if (missing.size) throw new Error(`No running container publishes VM port ${[...missing].join(", ")}`);
  for (const [key, guest] of targets) {
    if (ports.has(guest)) await checkBind(ports.get(guest), key.split("/")[1]);
  }
}
