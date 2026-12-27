// A slow or broken network and disk for one container, for tinydock slow. All of
// it is in the VM, so it goes with the container, and tinydock reset undoes it.
import { findContainer } from "./inspect.mjs";

const TIME = /^\d+(\.\d+)?(ms|s)$/;
const ms = text => parseFloat(text) * (text.endsWith("ms") ? 1 : 1000);

// Says what is wrong with the options, or nothing.
export function wrongSlow({ network, loss, rate, disk }) {
  if (network !== undefined && !(TIME.test(network) && ms(network) <= 60000)) return "--network must be a time such as 200ms, at most 60s";
  if (loss !== undefined && !(/^\d+(\.\d+)?%$/.test(loss) && parseFloat(loss) <= 100)) return "--loss must be a share such as 5%";
  if (rate !== undefined && !/^[1-9]\d*(kbit|mbit)$/.test(rate)) return "--rate must be a speed such as 500kbit or 10mbit";
  if (disk !== undefined && disk !== "fail" && !(TIME.test(disk) && ms(disk) <= 60000)) return "--disk must be a time such as 100ms, or fail";
}

// Prints what is on in the end: "network ..." for each interface, "disk ..."
export function slowScript(container, { network, loss, rate, disk, off }) {
  const netem = [network && `delay ${ms(network)}ms`, loss && `loss ${loss}`, rate && `rate ${rate}`].filter(Boolean).join(" ");
  const inject = disk && (disk === "fail" ? "error=EIO" : `delay_enter=${Math.round(ms(disk) * 1000)}`);
  const end = `[ -f $state ] && { kill $(cut -d' ' -f1 $state) 2>/dev/null; rm -f $state; usleep 300000; }`;
  return `exec 2>&1
${findContainer(container)}
state=/run/tinydock-slow-$id
pids=$(cat /sys/fs/cgroup/docker/$id/cgroup.procs 2>/dev/null)
[ -n "$pids" ] || { echo "${container} is not running" >&2; exit 1; }
first=$(echo $pids | cut -d' ' -f1)
in_net() { nsenter -n -t $first "$@"; }
devices=$(in_net ls /sys/class/net 2>/dev/null; in_net ip -o link | sed -n 's/^[0-9]*: \\(eth[0-9]*\\)[@:].*/\\1/p')
devices=$(echo "$devices" | grep '^eth' | sort -u)
own=1; [ /proc/$first/ns/net -ef /proc/1/ns/net ] && own=
${netem ? `[ -n "$own" ] && [ -n "$devices" ] || { echo "${container} has no network of its own" >&2; exit 1; }
for d in $devices; do in_net tc qdisc replace dev $d root netem ${netem} || exit 1; done` : ""}
${off ? `[ -n "$own" ] && for d in $devices; do in_net tc qdisc del dev $d root 2>/dev/null; done
${end}` : ""}
${inject ? `${end}
set --; for p in $pids; do set -- "$@" -p $p; last=$p; done
setsid strace -f -q -o /dev/null -e trace=fsync,fdatasync,syncfs,sync -e inject=fsync,fdatasync,syncfs${disk === "fail" ? "" : ",sync"}:${inject} "$@" </dev/null >/dev/null 2>$state.log &
tracer=$!; echo "$tracer ${disk}" >$state
i=0; until grep -q '^TracerPid:.*[1-9]' /proc/$last/status 2>/dev/null; do
  i=$((i + 1)); [ $i -lt 200 ] && [ -d /proc/$tracer ] || { echo "cannot follow ${container}: $(head -1 $state.log)" >&2; kill $tracer 2>/dev/null; rm -f $state; exit 1; }; usleep 50000
done` : ""}
if [ -n "$own" ]; then for d in $devices; do in_net tc qdisc show dev $d root | sed -n "s/^qdisc netem [^ ]* root refcnt [0-9]* limit [0-9]* */network $d /p" | sed "s/ seed [0-9]*//"; done; fi
if [ -f $state ]; then read tracer what <$state; if [ -d /proc/$tracer ]; then echo "disk $what"; else rm -f $state; fi; fi
exit 0`;
}
