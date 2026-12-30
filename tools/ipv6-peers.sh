#!/bin/bash
# Checks --ipv6-peers with real VMs, off and on. Run it from the checkout, on
# x86-64 Linux with a static C toolchain.
set -euo pipefail
td() { node bin/tinydock.mjs "$@"; }
guest() { td exec --vm "cluster/$1" "$2"; }
peer=fd42:7464:6f63:1::2
case ${1:-} in
  off)
    guest 1 'ping -c 1 -W 3 10.0.2.16'
    guest 1 'ip -6 addr add fd42:7464:6f63:1::1/64 dev eth0'
    guest 2 "ip -6 addr add $peer/64 dev eth0"
    sleep 3
    guest 1 "! ping -6 -c 1 -W 3 $peer"
    ;;
  on)
    guest 1 "ping -6 -c 2 -W 3 $peer & p=\$!; ping -c 2 -W 3 10.0.2.16 && wait \$p"
    guest 1 "ip -6 neigh | grep '$peer dev eth0 lladdr 02:00:00:00:77:02'"
    guest 1 "ping -6 -I eth0 -c 1 -W 3 fe80::ff:fe00:7702 && ping -6 -s 1452 -c 1 -W 3 $peer"
    # A listening peer on an unlisted port must remain unreachable.
    guest 2 "timeout 8 nc -l -s $peer -p 5010 >/tmp/blocked || true" &
    blocked=$!
    sleep 2
    guest 2 "ss -6 -lnt | grep :5010"
    guest 1 "echo forbidden | timeout 3 nc $peer 5010 || true"
    wait "$blocked"
    guest 2 "test ! -s /tmp/blocked"
    guest 2 "timeout 12 nc -l -s $peer -p 179 >/tmp/received" &
    listener=$!
    sleep 2
    guest 1 "echo hello | timeout 6 nc $peer 179"
    wait "$listener"
    guest 2 'grep -x hello /tmp/received'
    guest 2 '/mnt/host/udp' &
    listener=$!
    sleep 2
    guest 1 "/mnt/host/udp $peer"
    wait "$listener"
    echo "UDP echo passed"
    # A guest that routes stays reachable.
    guest 2 "sysctl -w net.ipv6.conf.all.forwarding=1"
    guest 1 "ip -6 neigh flush dev eth0 && ping -6 -c 2 -W 3 $peer"
    td checkpoint v6
    guest 1 'ip -6 addr del fd42:7464:6f63:1::1/64 dev eth0'
    td reset v6
    guest 1 "ip -6 neigh flush dev eth0 && ping -6 -c 2 -W 3 $peer"
    ;;
  *)
    dir=$(mktemp -d)
    trap 'rm -f "$dir/udp"; rmdir "$dir"' EXIT
    cc -static -O2 tools/ipv6-udp.c -o "$dir/udp"
    opts=(cluster --nodes 2 --mem 768m --network none)
    td "${opts[@]}" -- bash "$0" off
    td "${opts[@]}" --ipv6-peers tcp/179,udp/5000 --share "$dir" -- bash "$0" on
    ;;
esac
