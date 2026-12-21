// One guest job per dashboard refresh. Read the primary NIC only, avoiding
// double-counting traffic on Docker bridges and virtual interfaces.
export function guestMetrics(vm) {
  let previous, pending;
  async function sample() {
    const disk = vm.info.data === "disk";
    const { rc, output } = await vm.run(`
      awk '$1=="cpu" {print $2,$3,$4,$5,$6,$7,$8,$9}
           $1=="MemTotal:" || $1=="MemAvailable:" {print $2}
           $1=="eth0:" {print $2,$10}' /proc/stat /proc/meminfo /proc/net/dev
      df -kP /var/lib/docker ${disk ? "" : "/var/lib/containerd"} | awk 'NR>1 {print $2,$3}'
    `);
    const values = output.trim().split(/\s+/).map(Number);
    if (rc || values.length !== (disk ? 14 : 16) || !values.every(Number.isFinite)) return;
    const total = values.slice(0, 8).reduce((a, b) => a + b);
    const idle = values[3] + values[4];
    const [memory, available, rx, tx, capacity, used, , layers = 0] = values.slice(8);
    const now = performance.now();
    const elapsed = previous ? (now - previous.now) / 1000 : 0;
    const ticks = total - (previous?.total ?? 0);
    const busy = ticks - (idle - (previous?.idle ?? 0));
    const rate = key => elapsed > 0 ? Math.max(0, (key === "rx" ? rx : tx) - previous[key]) / elapsed : undefined;
    const result = {
      cpu: ticks > 0 ? Math.min(100, Math.max(0, 100 * busy / ticks)) : undefined,
      memory: (memory - available) * 1024, memoryTotal: memory * 1024,
      rx, tx, rxRate: rate("rx"), txRate: rate("tx"),
      storage: (used + layers) * 1024, capacity: disk ? capacity * 1024 : undefined,
    };
    previous = { now, total, idle, rx, tx };
    return result;
  }
  return () => pending ??= sample().catch(() => undefined).finally(() => { pending = null; });
}
