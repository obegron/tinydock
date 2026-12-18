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
