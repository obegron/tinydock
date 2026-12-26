export function parsePorts(specs) {
  const ports = new Map();
  const hosts = new Set();
  for (const spec of specs) {
    const match = /^(\d{1,5}):(\d{1,5})$/.exec(spec);
    const host = Number(match?.[1]), guest = Number(match?.[2]);
    if (!match || !host || !guest || host > 65535 || guest > 65535) {
      throw new Error(`Invalid port mapping ${spec}. Expected HOST:VM with ports from 1 to 65535`);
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
  if (missing.size) {
    const there = containers.flatMap(({ Names, Ports }) => (Ports ?? []).filter(({ PublicPort, IP }) => PublicPort && !IP?.includes(":"))
      .map(({ PublicPort, PrivatePort }) => `${PublicPort} (${Names?.[0]?.replace(/^\//, "")}, port ${PrivatePort} inside)`));
    throw new Error(`no container publishes port ${[...missing].join(", ")}. ${there.length ? `Published are ${there.join(", ")}` : "No ports are published"}`);
  }
}

// A live container list establishes API readiness and supplies the same
// port bindings used for validation and forwarding. Keep the lightweight
// ping when no explicit mappings need a list.
export async function probeDocker(port, ports, signal) {
  const url = "http://127.0.0.1:" + port;
  if (ports.size) {
    const res = await fetch(url + "/containers/json", { signal, redirect: "error" });
    const containers = res.ok && await res.json();
    if (!Array.isArray(containers)) throw new Error("Cannot list published Docker ports");
    return containers;
  }
  const res = await fetch(url + "/_ping", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: "error",
  });
  if (!res.ok || await res.text() !== "OK") throw new Error("Docker ping failed");
}
