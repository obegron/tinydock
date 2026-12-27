// What grows slowly in the containers of a VM, for tinydock inspect --watch.

// One line for each value: @sample SECONDS, then CONTAINER WHAT VALUE LIMIT
export const watchScript = (seconds, every) => `end=$(($(cut -d. -f1 /proc/uptime) + ${Number(seconds)}))
echo "@containers $(wget -qO- -Y off -T 10 http://127.0.0.1:2375/containers/json 2>/dev/null)"
while :; do
  read up rest </proc/uptime; echo "@sample $up"
  awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} END{print "- memory", (t-a)*1024, t*1024}' /proc/meminfo
  df -kP /var/lib/docker | awk 'NR==2{print "- docker-data", $3*1024, $2*1024}'
  for g in /sys/fs/cgroup/docker/*/; do
    id=$(basename $g); read p <$g/cgroup.procs && [ -n "$p" ] || continue
    echo "$id memory $(awk '/^(anon|shmem|slab_unreclaimable) /{s+=$2} END{printf "%d", s}' $g/memory.stat) $(cat $g/memory.max)"
    echo "$id threads $(cat $g/pids.current) $(cat $g/pids.max)"
    echo "$id open-files $(for q in $(cat $g/cgroup.procs); do ls /proc/$q/fd; done | wc -l) max"
    [ /proc/$p/ns/net -ef /proc/1/ns/net ] || echo "$id connections $(cat /proc/$p/net/tcp /proc/$p/net/tcp6 | awk '$4=="01"' | wc -l) max"
    f=/var/lib/docker/containers/$id/$id-json.log; [ -f $f ] && echo "$id log $(stat -c %s $f) max"
    awk '$3=="tmpfs" && $2 !~ "^/(proc|sys|dev$)" {print $2}' /proc/$p/mounts | while read -r m; do [ -d "/proc/$p/root$m" ] || continue
      set -- $(stat -f -c '%b %f %S' "/proc/$p/root$m") && echo "$id tmpfs:$m $((($1-$2)*$3)) $(($1*$3))"
    done
  done 2>/dev/null
  read up rest </proc/uptime; [ $(($\{up%.*} + ${Number(every)})) -le $end ] || break
  sleep ${Number(every)}
done
echo @end`;

const BYTES = /^(memory|docker-data|log|tmpfs:)/;
// Less than this is noise: a program that has just started, or a request at the moment of a look.
const least = what => what === "memory" ? 512 << 10 : BYTES.test(what) ? 64 << 10 : 3;

// Returns what grew: { container, what, first, last, limit, perMinute, fullIn }
export function growth(text) {
  const names = new Map(), series = new Map();
  let time, start, complete = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("@containers ")) {
      try { for (const { Id, Names } of JSON.parse(line.slice(12))) names.set(Id, Names[0].slice(1)); } catch {}
    } else if (line.startsWith("@sample ")) { time = parseFloat(line.slice(8)); start ??= time; }
    else if (line === "@end") complete = true;
    else {
      const [, id, what, value, limit] = /^(\S+) (.+) (\d+) (\d+|max)$/.exec(line) ?? [];
      if (!id) continue;
      const key = id + " " + what, one = series.get(key) ?? { container: id === "-" ? undefined : names.get(id) ?? id.slice(0, 12), what, points: [] };
      series.set(key, one);
      one.limit = limit === "max" ? undefined : Number(limit);
      one.points.push([time - start, Number(value)]);
    }
  }
  if (!complete) throw new Error("the report of the VM is not complete");
  const grown = [...series.values()].flatMap(({ container, what, limit, points }) => {
    if (points.length < 3) return [];
    const third = Math.max(1, Math.floor(points.length / 3)), middle = list => list.map(([, value]) => value).sort((a, b) => a - b)[Math.floor(list.length / 2)];
    const [a, b, c] = [points.slice(0, third), points.slice(third, -third), points.slice(-third)].map(middle);
    // Something that was filled once, such as a cache at the first request, stays level afterwards.
    if (!(c > a && b >= a && c > b) || points.at(-1)[1] - points[0][1] < least(what)) return [];
    const n = points.length, mt = points.reduce((sum, [t]) => sum + t, 0) / n, mv = points.reduce((sum, [, v]) => sum + v, 0) / n;
    const slope = points.reduce((sum, [t, v]) => sum + (t - mt) * (v - mv), 0) / points.reduce((sum, [t]) => sum + (t - mt) ** 2, 0);
    if (!(slope > 0)) return [];
    const last = points.at(-1)[1];
    return [{ container, what, first: points[0][1], last, limit, perMinute: Math.round(slope * 600) / 10, fullIn: limit === undefined ? undefined : Math.max(0, Math.round((limit - last) / slope)) }];
  });
  return grown.sort((a, b) => (a.fullIn ?? Infinity) - (b.fullIn ?? Infinity));
}

const size = bytes => bytes >= 10 * 2 ** 20 ? `${Math.round(bytes / 2 ** 20)} MiB` : bytes >= 2 ** 20 ? `${(bytes / 2 ** 20).toFixed(1)} MiB` : `${Math.round(bytes / 1024)} KiB`;
export function describeGrowth(grown, table, duration, name) {
  if (!grown.length) return `${name}: nothing grew. A leak can need more time, or requests that cause it.`;
  const show = (what, value) => BYTES.test(what) ? size(value) : String(Math.round(value * 10) / 10);
  return `${name}:\n` + table([["CONTAINER", "WHAT", "FIRST", "NOW", "A MINUTE", "LIMIT", "FULL IN"], ...grown.map(({ container, what, first, last, perMinute, limit, fullIn }) =>
    [container ?? "(the VM)", what.replace("tmpfs:", "tmpfs ").replaceAll("-", " "), show(what, first), show(what, last), "+" + show(what, perMinute), limit === undefined ? "none known" : show(what, limit), fullIn === undefined ? "" : fullIn > 7 * 86400 ? "over a week" : duration(fullIn * 1000)])]);
}
