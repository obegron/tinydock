import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// One relay per cluster. Keep the same private addresses for copies and
// restores, but never reuse the WebSocket credentials across relay starts.
export function peerNetwork(text, count, resolve = require.resolve) {
  if (text === undefined) return;
  const ports = text === "ping" ? [] : text.split(",");
  for (const rule of ports) {
    const port = Number(rule.split("/")[1]);
    if (!/^(tcp|udp)\/[1-9]\d{0,4}$/.test(rule) || port > 65535)
      throw new Error("use ping or a list such as tcp/179,udp/5000");
    // Docker API, Swarm, overlay, Kubernetes and TinyDock command ports.
    if ([2375, 2376, 2377, 4789, 6443, 7946, 8472, 10250].includes(port) ||
        (port >= 1024 && port <= 1279) || (port >= 20000 && port < 30000))
      throw new Error(`port ${port} is reserved for cluster services or VM management`);
  }
  try { resolve("rootlessrelay/ipv6_switch.js"); }
  catch { throw new Error("install a RootlessRelay build with IPv6 peer support first"); }

  const peers = Array.from({ length: count }, (_, i) => ({
    token: randomBytes(32).toString("hex"),
    mac: "02:00:00:00:77:" + (i + 1).toString(16).padStart(2, "0"),
    address: "fd42:7464:6f63:0001:0000:0000:0000:" + (i + 1).toString(16).padStart(4, "0"),
  }));
  return {
    manifest: JSON.stringify({ peers, ports }),
    url: (base, i) => base + peers[i].token,
    setup: i => `ip -6 addr replace ${peers[i].address}/64 dev eth0 || exit 1
for attempt in 1 2 3 4 5; do
  if ip -6 -o addr show dev eth0 scope global | grep -F 'fd42:7464:6f63:1::${i + 1}/64 ' | grep -vqE 'tentative|dadfailed'; then exit 0; fi
  sleep 1
done
echo "IPv6 address did not become ready"; exit 1`,
  };
}
