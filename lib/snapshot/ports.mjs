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

export function checkPorts(ports, containers) {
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
}
