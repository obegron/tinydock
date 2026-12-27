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
// relay learn the address via ARP without running Alpine's route setup
// again. Leave udhcpc running for the normal scheduled renewal.
export const announce = (ip = "10.0.2.15") => `
if read -r mtu < /sys/class/net/eth0/mtu && [ "$mtu" = 1500 ]; then
  while read -r iface dest gateway rest; do
    [ "$iface $dest $gateway" = "eth0 00000000 0202000A" ] || continue
    arping -q -f -I eth0 -s ${ip} -c 1 -w 1 10.0.2.2 && exit 0
    break
  done < /proc/net/route
fi
`;

// DNS no longer has to match the capture: the restoring host's settings
// are written on every resume.
export function defaultNetwork(ip, env = process.env) {
  const custom = ["GATEWAY_IP", "DHCP_START", "DHCP_END"].some(k => env[k]);
  return ip === "10.0.2.15" && !custom;
}

// resolv.conf for the restoring host: its DNS server and search list, both
// already validated (an IPv4 address and plain domain names).
export function resolvConf(nameserver, search = []) {
  if (!isIPv4(nameserver)) throw new Error(`Invalid DNS server ${nameserver}`);
  if (!search.every(name => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) && name.length <= 253))
    throw new Error("Invalid DNS search list");
  return `nameserver ${nameserver}\n` + (search.length ? `search ${search.join(" ")}\n` : "");
}

// Install the restoring host's DNS the way tdio's fast path does: resolv.conf
// for now, udhcpc.conf so lease renewals keep the search list.
export function installDns(conf) {
  const search = /^search (.*)$/m.exec(conf)?.[1];
  return `
printf '%s' '${conf}' > /etc/resolv.conf.td && mv -f /etc/resolv.conf.td /etc/resolv.conf || exit $?
${search ? `mkdir -p /etc/udhcpc && printf 'search="%s"\\n' '${search}' > /etc/udhcpc/udhcpc.conf || exit $?`
    : "rm -f /etc/udhcpc/udhcpc.conf"}
`;
}

export function reconnect(ip, env = process.env, conf) {
  const dns = conf ? installDns(conf) : "";
  return dns + (defaultNetwork(ip, env) ? announce() + renewLease : renewLease);
}

// The relay numbers host-side connections from the same port after every
// start. A guest socket still connected to the relay (10.0.2.2) at capture
// shares its addresses with the first connection after restore, and that
// handshake never completes. Close host connections from the host side
// (the guest then ends in CLOSED, not TIME_WAIT) and wait for them here.
// Those that the guest closed itself would stay for a minute: ss -K removes them.
export async function closeRelayConnections(vm, attempts = 100, env = process.env) {
  const gateway = env.GATEWAY_IP || "10.0.2.2";
  if (!isIPv4(gateway) || !Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error("Invalid relay gateway or retry count");
  // Match only the foreign address column, including IPv4-mapped IPv6.
  // An inspection failure must not look like an empty socket table.
  const { rc, output } = await vm.run(`left=${attempts}
while :; do
  ss -K -tn state time-wait dst ${gateway} >/dev/null 2>&1
  ss -K -tn state time-wait dst "[::ffff:${gateway}]" >/dev/null 2>&1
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
