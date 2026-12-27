// tinydock wait: whether servers in a VM really answer, seen from inside and from this computer.
import net from "node:net";
import { hexAddress } from "./why.mjs";

export function parseTargets(names) {
  return names.map(text => {
    if (/^https?:\/\//i.test(text)) { try { return { name: "", key: text, url: new URL(text).href }; } catch { throw new Error(`${text} is not an address`); } }
    if (/^\d+$/.test(text)) {
      if (Number(text) < 1 || Number(text) > 65535) throw new Error(`${text} is not a port`);
      return { name: "", key: `port ${text}`, port: Number(text) };
    }
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(text)) throw new Error(`${text} is not a name, a port or an address such as http://localhost:8080/health`);
    return { name: text, key: text };
  });
}

// From this computer. Docker and the relay accept connections before the program does, and
// then close them. So one counts if it stays open, or if the server says something.
export const probesOf = host => ({
  port: (port, patience = 700) => new Promise(resolve => {
    const socket = net.connect({ host, port }), done = problem => { clearTimeout(timer); socket.destroy(); resolve(problem); };
    let timer = setTimeout(done, 5000, "does not answer");
    socket.once("connect", () => { clearTimeout(timer); timer = setTimeout(done, patience); });
    socket.once("data", () => done()).once("end", () => done("closes connections at once")).once("error", error => done(error.code === "ECONNREFUSED" ? "is closed on this computer" : `fails: ${error.code ?? error.message}`));
  }),
  url: async (url, limit = 30000) => {
    try {
      const answer = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(limit, 30000))) });
      await answer.body?.cancel();
      return answer.status < 400 ? undefined : `answers with status ${answer.status}`;
    } catch (error) { return error.name === "TimeoutError" ? "does not answer" : `does not answer (${error.cause?.code ?? error.cause?.message ?? error.message})`; }
  },
});

const COMPOSE = "com.docker.compose.service", SWARM = "com.docker.swarm.service.name";
const shown = ({ Names, Id }) => (Names[0] ?? Id.slice(0, 12)).replace(/^\//, "");

// The TCP ports where the network of a container listens, from /proc/net/tcp and tcp6
export function listening(text) {
  const open = new Set(), local = new Set();
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[3] !== "0A") continue;
    const { ip, port } = hexAddress(f[1]);
    (ip.startsWith("127.") || ip === "::1" ? local : open).add(port);
  }
  return { open, local };
}

async function container(summary, { docker, inside, probe }) {
  const info = await docker(`/containers/${summary.Id}/json`), name = shown(summary);
  if (!info) return { failed: true, text: "was removed" };
  const { State: state, Config: config, NetworkSettings, HostConfig } = info;
  if (state.Restarting) return { text: `starts again and again (exit code ${state.ExitCode}): docker logs ${name}` };
  if (state.Status === "created") return { text: `has not started. To see why: docker start ${name}` };
  if (!state.Running) return state.ExitCode === 0 ? { ready: true, text: "is done, with exit code 0" } : { failed: true, text: `ended with exit code ${state.ExitCode}: docker logs ${name}` };
  if (state.Paused) return { text: `is paused: docker unpause ${name}` };
  const ports = Object.entries(NetworkSettings.Ports ?? {}).filter(([key]) => key.endsWith("/tcp")).map(([key, list]) => ({ port: parseInt(key), published: [...new Set((list ?? []).map(({ HostPort }) => Number(HostPort)))] }));
  const published = ports.filter(({ published }) => published.length), named = [...new Set([...ports.map(({ port }) => port), ...Object.keys(config.ExposedPorts ?? {}).filter(key => key.endsWith("/tcp")).map(key => parseInt(key))])];
  // Ports in the network of the VM belong to nobody in particular.
  const { open, local } = listening(await inside(summary.VM ?? 1, `cat /proc/${state.Pid}/net/tcp /proc/${state.Pid}/net/tcp6`));
  const missing = published.length ? published.map(({ port }) => port).filter(port => !open.has(port)) : named.some(port => open.has(port)) ? [] : named;
  if (missing.length) {
    const own = missing.filter(port => local.has(port)), other = [...open].filter(port => !named.includes(port) && HostConfig.NetworkMode !== "host" && port < 32768);
    return { text: own.length ? `listens on port ${own.join(", ")} only for itself (127.0.0.1). It must listen on 0.0.0.0` : `does not listen on port ${missing.join(published.length ? ", " : " or ")} yet${other.length ? `, but on ${other.join(", ")}` : ""}` };
  }
  if (state.Health && state.Health.Status !== "healthy") return { text: `is ${state.Health.Status === "starting" ? "not healthy yet" : "unhealthy"}${state.Health.Log?.at(-1)?.Output?.trim() ? `: ${state.Health.Log.at(-1).Output.trim().split("\n").at(-1).slice(0, 150)}` : ""}` };
  const outside = published.flatMap(({ published }) => published);
  for (const port of outside) { const problem = await probe.port(port); if (problem) return { taken: problem === TAKEN, text: `listens, but port ${port} ${problem}` }; }
  const others = HostConfig.NetworkMode === "host" ? [] : [...open].filter(port => port < 32768);
  const used = published.length ? published.map(({ port }) => port) : named.length ? named.filter(port => open.has(port)) : others;
  return { ready: true, text: used.length ? `answers on port ${(outside.length ? outside : used).join(", ")}${state.Health ? " and is healthy" : ""}` : state.Health ? "is healthy" : "runs. It names no port, listens nowhere so far and has no health check, so more cannot be said" };
}

const TAKEN = "belongs to another program on this computer. Publish another one";

// One look. taken: only another program on this computer is in the way. targets: what is waited for from now on. known: results that hold already, by name
export async function check({ targets, known = new Map(), docker, inside, probe: plain, busy = new Set(), left = 30000 }) {
  let all = [], services = [];
  // Another program that has the port would answer in the place of the container.
  const probe = { ...plain, port: async port => busy.has(port) ? TAKEN : plain.port(port) };
  if (docker && (!targets.length || targets.some(({ name }) => name))) all = await docker("/containers/json?all=1") ?? [];
  if (!targets.length || targets.some(({ name, id }) => name && !id)) services = await docker("/services?status=true") ?? [];
  if (!targets.length) targets = [...services.map(({ Spec: { Name } }) => ({ name: Name, key: Name })),
    ...all.filter(({ State, Labels }) => ["running", "restarting", "paused"].includes(State) && !Labels?.[SWARM]).map(one => ({ name: shown(one), key: shown(one), id: one.Id }))];
  const results = await Promise.all(targets.map(async target => {
    if (known.has(target.key)) return known.get(target.key);
    const { key, name, id, port, url } = target, result = await (async () => {
      if (port || url) { const problem = port ? await plain.port(port) : await probe.url(url, left); return problem ? { text: problem } : { ready: true, text: "answers" }; }
      const service = !id && services.find(({ Spec }) => Spec.Name === name);
      const own = service ? all.filter(({ Labels, State }) => Labels?.[SWARM] === name && State === "running") : all.filter(one => id ? one.Id === id : shown(one) === name || (name.length >= 4 && one.Id.startsWith(name)));
      if (service) {
        // The old containers answer until the last one is replaced.
        const { State: update = "", Message = "" } = service.UpdateStatus ?? {};
        if (/^(updating|rollback_started)$/.test(update)) return { text: `is being ${update === "updating" ? "updated" : "rolled back"}: docker service ps ${name}` };
        if (/paused$/.test(update)) return { failed: true, text: `stopped in the middle of an update: ${Message}` };
        const { RunningTasks: running = own.length, DesiredTasks: desired = service.Spec.Mode?.Replicated?.Replicas ?? 1 } = service.ServiceStatus ?? {};
        if (running < desired || own.length < desired) return { text: `has ${Math.min(running, own.length)} of ${desired} containers: docker service ps ${name}` };
      } else if (!own.length) own.push(...all.filter(({ Labels }) => Labels?.[COMPOSE] === name));
      if (!own.length) return id ? { failed: true, text: "was removed" } : { failed: true, text: "is no container and no service here" };
      const each = await Promise.all(own.map(async one => ({ who: shown(one), ...await container(one, { docker, inside, probe }) })));
      const worst = each.find(one => one.failed) ?? each.find(one => !one.ready);
      // A service gets a new container for one that failed.
      if (worst) return { failed: worst.failed && !service, taken: worst.taken, text: `${worst.who === key ? "" : `${worst.who} `}${worst.text}` };
      const outside = service ? (service.Endpoint?.Ports ?? []).filter(({ Protocol, PublishMode, PublishedPort }) => Protocol === "tcp" && PublishMode !== "host" && PublishedPort) : [];
      for (const { PublishedPort } of outside) { const problem = await probe.port(PublishedPort); if (problem) return { taken: problem === TAKEN, text: `runs, but port ${PublishedPort} ${problem}` }; }
      return { ready: true, text: outside.length ? `answers on port ${outside.map(({ PublishedPort }) => PublishedPort).join(", ")}` : each[0].text };
    })();
    return { name: key, ready: false, ...result };
  }));
  return { targets, results };
}

// What to say while nothing new gets ready. all: it waits for everything that runs.
export function stillWaiting(results, all) {
  const missing = results.filter(({ ready }) => !ready), ready = results.filter(({ ready }) => ready).map(({ name }) => name);
  return [...missing.map(one => `still waiting: ${waitText(one)}`),
    ...(all && ready.length ? [`if ${missing.length > 1 ? "these are" : "this is"} no server, name the others: tinydock wait ${ready.join(" ")}`] : [])];
}

export const waitText = ({ name, text, ready }, ms) => `${name} ${text}${ready && ms >= 1000 ? `, after ${(ms / 1000).toFixed(1)} s` : ""}`;
