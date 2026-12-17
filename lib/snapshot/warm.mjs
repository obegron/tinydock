// Warm connections: start database backends before capture so a restored VM
// does not pay for them. See rootfs/tdwarm.c for the protocol details.
//
// tdwarm runs in the guest next to a container that publishes a VM port.
// It binds a VM port of its own and joins the container's network namespace
// for its upstream connections. During save, the caller's learn() callback
// connects its real clients through tdwarm, which records their startup
// packets. tdwarm then opens `connections` idle backends per packet. Restore
// points the published port's host forward at tdwarm instead of the
// container, for the captured container only.
import { check, MAX_WARM } from "./format.mjs";

// Normalizes the save option. Accepts one entry or an array.
export function parseWarmOption(value, docker) {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  check(docker, "warm requires docker: true");
  check(list.length > 0 && list.length <= MAX_WARM, `warm accepts 1 to ${MAX_WARM} entries`);
  const ports = new Set();
  return list.map(entry => {
    check(entry && typeof entry === "object", "Expected a warm entry object");
    const { port, connections = 4, learn } = entry;
    check(Number.isInteger(port) && port > 0 && port < 65536, "warm port must be a VM port from 1 to 65535");
    check(!ports.has(port), `Duplicate warm port ${port}`);
    ports.add(port);
    check(Number.isInteger(connections) && connections > 0 && connections <= 64,
      "warm connections must be an integer from 1 to 64");
    check(typeof learn === "function", "warm learn must be a function");
    return { port, connections, learn };
  });
}

// Maps a container ID to its published VM ports and the tdwarm ports that
// replace them, for AutoForward.
export function warmTargets(warm = []) {
  const targets = new Map();
  for (const { container, port, target } of warm) {
    if (!targets.has(container)) targets.set(container, new Map());
    targets.get(container).set(port, target);
  }
  return targets;
}

const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;

// Starts tdwarm for each entry, runs learn(), warms the backends and returns
// the manifest entries. `docker` is a Docker API client, `run` runs a guest
// shell script and returns its output, `forward(vmPort)` returns a host port
// forward { id, port } and `unforward(id)` removes it.
export async function captureWarm(entries, { docker, run, forward, unforward, log, wait }) {
  const manifest = [];
  if (!entries.length) return manifest;
  const { json: containers } = await docker("GET", "/containers/json");
  check(Array.isArray(containers), "Cannot list containers for warm connections");
  for (const { port, connections, learn } of entries) {
    const container = containers.find(c => (c.Ports || []).some(p => p.PublicPort === port && p.Type === "tcp"));
    check(container, `No running container publishes VM port ${port}/tcp`);
    const { PrivatePort: privatePort } = container.Ports.find(p => p.PublicPort === port && p.Type === "tcp");
    const { json: info } = await docker("GET", `/containers/${container.Id}/json`);
    const pid = info?.State?.Pid;
    check(Number.isInteger(pid) && pid > 0, `Container for VM port ${port} is not running`);
    const sock = `/run/tdwarm-${port}.sock`, portFile = `/run/tdwarm-${port}.port`, logFile = `/var/log/tdwarm-${port}.log`;
    const target = Number((await run(`rm -f ${portFile}
setsid tdwarm serve --listen 0.0.0.0:0 --netns /proc/${pid}/ns/net --upstream 127.0.0.1:${privatePort} \\
  --control ${sock} --port-file ${portFile} --learn </dev/null >>${logFile} 2>&1 &
i=0
until [ -s ${portFile} ]; do
  i=$((i + 1))
  if [ $i -gt 100 ]; then cat ${logFile} >&2; exit 1; fi
  sleep 0.1
done
cat ${portFile}`)).trim());
    check(Number.isInteger(target) && target > 0 && target < 65536, "tdwarm did not report its port");
    const fwd = await forward(target);
    try {
      await wait(Promise.resolve(learn({ host: "127.0.0.1", port: fwd.port })));
    } finally { await unforward(fwd.id); }
    const report = await run(`tdwarm ctl ${sock} ${quote(`warm ${connections}`)} && tdwarm ctl ${sock} ${quote("learn off")}`);
    log?.(`Warm connections for VM port ${port}: ${report.trim().replace(/\n/g, "; ")}`);
    manifest.push({ port, target, container: container.Id });
  }
  return manifest;
}
