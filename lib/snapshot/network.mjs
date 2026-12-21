import { isIPv4 } from "node:net";

// Match the client started by rootfs/init. Shell builtins can stop at the
// first match instead of making pidof inspect every process in the VM.
const renewLease = `
for proc in /proc/[0-9]*; do
  read -r name 2>/dev/null < "$proc/comm" || continue
  [ "$name" = udhcpc ] || continue
  {
    read -r -d '' cmd && read -r -d '' flag && read -r -d '' iface
  } 2>/dev/null < "$proc/cmdline" || continue
  [ "\${cmd##*/} $flag $iface" = "udhcpc -i eth0" ] || continue
  kill -USR1 "\${proc##*/}"
  exit $?
done
echo "Cannot find DHCP client for eth0" >&2
exit 1`;

// A restored guest retains its lease and monotonic clock. Let the fresh
// relay learn the address via ARP without running Alpine's route and DNS
// setup again. Leave udhcpc running for the normal scheduled renewal.
const announce = `
if read -r dns < /etc/resolv.conf && [ "$dns" = "nameserver 8.8.8.8" ] &&
   read -r mtu < /sys/class/net/eth0/mtu && [ "$mtu" = 1500 ]; then
  while read -r iface dest gateway rest; do
    [ "$iface $dest $gateway" = "eth0 00000000 0202000A" ] || continue
    arping -q -f -I eth0 -s 10.0.2.15 -c 1 -w 1 10.0.2.2 && exit 0
    break
  done < /proc/net/route
fi
`;

export function defaultNetwork(ip, env = process.env) {
  const custom = ["GATEWAY_IP", "DHCP_START", "DHCP_END", "DNS_SERVER_IP"].some(k => env[k]);
  return ip === "10.0.2.15" && !custom;
}

export function reconnect(ip, env = process.env) {
  return defaultNetwork(ip, env) ? announce + renewLease : renewLease;
}

// The relay numbers host-side connections from the same port after every
// start. A guest socket still connected to the relay (10.0.2.2) at capture
// shares its addresses with the first connection after restore, and that
// handshake never completes. Close host connections from the host side
// (the guest then ends in CLOSED, not TIME_WAIT) and wait for them here.
export async function closeRelayConnections(vm, attempts = 100, env = process.env) {
  const gateway = env.GATEWAY_IP || "10.0.2.2";
  if (!isIPv4(gateway) || !Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error("Invalid relay gateway or retry count");
  // Match only the foreign address column, including IPv4-mapped IPv6.
  // An inspection failure must not look like an empty socket table.
  const { rc, output } = await vm.run(`left=${attempts}
while :; do
  sockets=$(netstat -tn) || exit 2
  peers=$(printf '%s\\n' "$sockets" | awk '
    { peer = $5; sub(/^::ffff:/, "", peer); sub(/:[0-9]+$/, "", peer) }
    peer == "${gateway}" { print }
  ') || exit 2
  [ -n "$peers" ] || exit 0
  left=$((left - 1))
  [ "$left" -gt 0 ] || break
  usleep 100000 || exit 2
done
printf '%s\\n' "$peers"
exit 1`);
  if (rc === 1) throw new Error("Guest TCP connections to the relay are still open. Close them before saving:\n" + output.trim());
  if (rc !== 0) throw new Error("Cannot inspect guest TCP connections before saving: " + output.trim());
}
