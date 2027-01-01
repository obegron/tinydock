// Mirror published container ports onto the host: when a container starts with
// -p/-P, forward host 127.0.0.1:<HostPort> -> vm:<HostPort> through the relay,
// and drop the rule when it stops. Testcontainers and friends read the mapped
// port from the API and connect to DOCKER_HOST's address, so this just works.
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";

// Why a host port cannot be opened, or null when it can.
export function hostPortProblem(port, proto, bind = "127.0.0.1") {
  return new Promise(resolve => {
    const socket = proto === "udp" ? dgram.createSocket(net.isIPv6(bind) ? "udp6" : "udp4") : net.createServer();
    socket.once("error", e => resolve(e.code));
    const free = () => socket.close(() => resolve(null));
    if (proto === "udp") socket.bind(port, bind, free);
    else socket.listen(port, bind, free);
  });
}
function explain(port, reason) {
  if (/EADDRINUSE/.test(reason)) return `Port ${port} on this computer is in use by another program or container. Publish another host port.`;
  if (/already forwarded/.test(reason)) return `Port ${port} on this computer leads to another container already.`;
  if (/EACCES|EPERM/.test(reason)) return `Port ${port} on this computer needs administrator rights. Publish a host port from 1024 up.`;
  return `Port ${port} on this computer cannot be opened: ${reason}`;
}

// Fills in the host ports that a new container leaves to Docker (-P, -p 80, and
// Testcontainers). Docker only knows what is free in its own VM, so two VMs
// would choose the same ones. exposed(image) lists the ports of an image.
export function portChooser({ range: [first, last] = [20000, 29999], bind, problem = hostPortProblem }) {
  let next = first + Math.floor(Math.random() * (last - first + 1));
  async function free(proto) {
    for (let tries = last - first; tries >= 0; tries--) {
      const port = next;
      next = next === last ? first : next + 1;
      if (!await problem(port, proto, bind)) return String(port);
    }
    return ""; // Docker says what is wrong
  }
  return async (config, exposed) => {
    const host = config.HostConfig;
    if (!host || /^(host|none|container:)/.test(host.NetworkMode ?? "")) return;
    const bindings = { ...host.PortBindings };
    if (host.PublishAllPorts) for (const key of [...Object.keys(config.ExposedPorts ?? {}), ...await exposed(config.Image)]) bindings[key] ??= [];
    for (const [key, list] of Object.entries(bindings)) {
      const proto = key.split("/")[1] || "tcp";
      if (!["tcp", "udp"].includes(proto)) continue;
      bindings[key] = await Promise.all((list?.length ? list : [{}]).map(async item => /[1-9]/.test(item.HostPort ?? "") ? item : { HostIp: "", ...item, HostPort: await free(proto) }));
    }
    host.PortBindings = bindings;
  };
}

// With --bind 0.0.0.0, a port that is published only for this computer
// (-p 127.0.0.1:8080:80) still stays closed to others.
const onlyHere = ip => /^127\.|^::1$/.test(ip ?? "");

// Published ports that another program on this computer has, for tinydock list --json and wait
export const busyPorts = (...forwards) => { const all = new Set(forwards.flatMap(one => [...one?.busy ?? []])); return all.size ? [...all] : undefined; };

const isService = id => id.startsWith("service ");

export class AutoForward {
  constructor({ relay, vmIp, upstreamPort, bind = "127.0.0.1", portMap = new Map(), log, warn = log }) {
    Object.assign(this, { relay, vmIp, upstreamPort, bind, portMap, log, warn });
    this.retry = new Set();
    this.byContainer = new Map(); // id -> [{ruleId, port, proto}]
    this.failed = new Map(); // id -> Map("port/proto" -> why it is not reachable)
    this.busy = new Set(); // host ports that another program has
    this.held = new Set(); // "port/proto" on the host until the relay has closed it
  }

  // Before a container starts: why one of its host ports cannot be opened.
  async portProblem(id) {
    const info = await this.get(`/containers/${encodeURIComponent(id)}/json`);
    for (const [key, bindings] of Object.entries(info?.HostConfig?.PortBindings || {})) {
      const proto = key.split("/")[1] || "tcp";
      for (const { HostPort, HostIp } of bindings || []) {
        const guest = Number(HostPort);
        if (!guest || !["tcp", "udp"].includes(proto)) continue; // Docker chooses, or a range
        const port = this.portMap.get(guest) ?? guest;
        if (this.held.has(`${port}/${proto}`)) continue;
        const reason = await hostPortProblem(port, proto, onlyHere(HostIp) && !onlyHere(this.bind) ? "127.0.0.1" : this.bind);
        if (reason) return explain(port, reason);
      }
    }
    return null;
  }

  async start(containers) {
    if (this.portMap.size) {
      // Reuse the list checked for port conflicts. Once the event stream
      // opens, reconcile against a fresh list to cover the startup gap.
      if (containers) {
        for (const container of containers) await this.add(container.Id, container);
      } else await this.reconcile();
      if (this.retry.size) throw new Error("Incomplete port forwarding during restore");
      const active = new Set([...this.byContainer.values()].flat().map(r => r.guestPort));
      for (const port of this.portMap.keys()) {
        if (!active.has(port)) throw new Error(`Failed to forward VM port ${port}`);
      }
    } else if (containers) {
      for (const container of containers) await this.add(container.Id, container);
    } else {
      // Containers can run already. Open their ports before anyone hears that
      // the VM is ready. The event stream tries again what fails here.
      await this.reconcile().catch(() => {});
    }
    this.watch();
  }

  // Bring the rules in line with the running containers (missed events, restarts).
  async reconcile() {
    const list = await this.get("/containers/json");
    if (!list) return;
    const running = new Set(list.map((c) => c.Id));
    // Another program took these ports during a checkpoint. add() says so, and tries again.
    if (this.relay.lost?.size) for (const [id, rules] of this.byContainer) {
      for (const rule of rules.filter(({ ruleId }) => this.relay.lost.delete(ruleId))) {
        rules.splice(rules.indexOf(rule), 1);
        this.held.delete(`${rule.port}/${rule.proto}`);
        this.retry.add(id);
      }
    }
    for (const id of [...this.byContainer.keys()]) if (!running.has(id) && !isService(id)) await this.remove(id);
    for (const id of running) await this.add(id);
    await this.services();
  }

  // Ports of swarm services. Every VM of the swarm passes them on to the right
  // one, but only a manager knows them. Others answer with an error.
  async services() {
    const list = await this.get("/services").catch(() => null);
    if (!Array.isArray(list) || this.stopped) return;
    const wanted = new Map(list.map(({ ID, Spec, Endpoint }) => {
      // With the mode "host", it is a port of the container.
      const ports = (Endpoint?.Ports ?? []).filter(({ PublishMode, PublishedPort }) => PublishMode !== "host" && PublishedPort)
        .map(({ PublishedPort, Protocol }) => ({ PublicPort: PublishedPort, Type: Protocol }));
      // Other ports, another id: then the old ones go first.
      return [`service ${ID} ${ports.map(({ PublicPort, Type }) => `${PublicPort}/${Type}`).sort()}`, { Names: [`/${Spec.Name}`], Ports: ports }];
    }));
    for (const id of [...this.byContainer.keys()]) if (isService(id) && !wanted.has(id)) await this.remove(id);
    for (const [id, summary] of wanted) await this.add(id, summary).catch(() => {});
  }

  get(path) {
    return fetch(`http://127.0.0.1:${this.upstreamPort}${path}`).then((r) => (r.ok ? r.json() : null));
  }

  async add(id, summary) {
    if (this.stopped || (this.byContainer.has(id) && !this.retry.has(id))) return;
    this.retry.delete(id);
    const rules = this.byContainer.get(id) || [];
    this.byContainer.set(id, rules); // claim it now: events and reconcile can race
    const want = new Map();
    function publish(port, proto, ip) {
      if (!port || (proto !== "tcp" && proto !== "udp")) return;
      const key = `${port}/${proto}`;
      want.set(key, { port: Number(port), proto, local: onlyHere(ip) && want.get(key)?.local !== false });
    }
    let name;
    if (Array.isArray(summary?.Ports)) {
      name = summary.Names?.[0];
      for (const p of summary.Ports) publish(p.PublicPort, p.Type, p.IP);
    } else {
      const info = await this.get(`/containers/${id}/json`).catch(() => null);
      if (!info) { if (this.byContainer.get(id) === rules) this.retry.add(id); return; }
      name = info.Name;
      for (const [key, bindings] of Object.entries(info.NetworkSettings?.Ports || {})) {
        const proto = key.split("/")[1] || "tcp";
        for (const b of bindings || []) publish(b.HostPort, proto, b.HostIp);
      }
    }
    const pending = [];
    for (const { port, proto, local } of want.values()) {
      if (rules.some(r => r.guestPort === port && r.proto === proto)) continue;
      pending.push({
        type: "port", vm: this.vmIp, port, protocols: [proto],
        host_port: this.portMap.get(port) ?? port, bind_address: local && !onlyHere(this.bind) ? "127.0.0.1" : this.bind,
      });
    }
    let limit = 256; // Maximum atomic batch accepted by rootlessRelay.
    while (pending.length) {
      if (this.byContainer.get(id) !== rules) return;
      const batch = pending.splice(0, limit);
      let created;
      try {
        created = await this.relay.api("POST", "/api/rules", batch);
      } catch (e) {
        if (this.byContainer.get(id) === rules) this.retry.add(id);
        if (summary && this.portMap.size) {
          this.log?.(`cannot forward ports for ${id}: ${e.message}`);
          throw e;
        }
        // The relay accepts all or nothing. One busy port should not take
        // the container's other ports with it.
        if (batch.length > 1) {
          pending.unshift(...batch);
          limit = 1;
          continue;
        }
        const { host_port: port, port: guest, protocols: [proto] } = batch[0];
        const failed = this.failed.get(id) ?? new Map(), why = explain(port, e.message);
        if (/EADDRINUSE/.test(e.message)) this.busy.add(port);
        // Retried every 30 s, so report it once.
        if (failed.get(`${guest}/${proto}`) !== why) this.warn?.(`${name?.replace(/^\//, "") || id.slice(0, 12)} is not reachable: ${why}`);
        this.failed.set(id, failed.set(`${guest}/${proto}`, why));
        continue;
      }
      if (this.byContainer.get(id) !== rules) {
        await Promise.all(created.map(r => this.relay.unforward(r.id)));
        return;
      }
      for (const [j, { id: ruleId }] of created.entries()) {
        const { port: guestPort, host_port: port, protocols: [proto] } = batch[j];
        rules.push({ ruleId, port, guestPort, proto });
        this.held.add(`${port}/${proto}`);
        this.busy.delete(port);
        this.failed.get(id)?.delete(`${guestPort}/${proto}`);
        this.log?.(`forward ${this.bind}:${port}/${proto} -> ${name?.slice(1) || id.slice(0, 12)}`);
      }
    }
  }

  async remove(id) {
    const rules = this.byContainer.get(id);
    if (!rules) return;
    this.retry.delete(id);
    this.byContainer.delete(id);
    this.failed.delete(id);
    for (const r of rules) {
      try { await this.relay.unforward(r.ruleId); }
      finally { this.held.delete(`${r.port}/${r.proto}`); }
      this.log?.(`unforward ${this.bind}:${r.port}/${r.proto}`);
    }
  }

  // The relay drops guest connections that are idle for too long, which would
  // silently kill an idle event stream. So the stream is recycled every 30 s,
  // and each new stream starts with a reconcile to cover the gap.
  watch(ready) {
    if (this.stopped) return ready?.();
    let again = false, next;
    const restart = (ms) => {
      if (again || this.stopped) return;
      again = true;
      clearTimeout(cycle);
      req.destroy();
      next = setTimeout(() => this.watch(), ms);
    };
    const filters = encodeURIComponent(JSON.stringify({ type: ["container", "service"], event: ["start", "die", "destroy", "create", "update", "remove"] }));
    const req = http.get({ host: "127.0.0.1", port: this.upstreamPort, path: `/events?filters=${filters}` }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev !== "object") continue;
          const id = ev.id || ev.Actor?.ID;
          if (ev.Type === "service") {
            // Swarm gives a new service its ports a moment later.
            for (const ms of [0, 500, 2000]) setTimeout(() => this.stopped || this.services().catch(() => {}), ms).unref();
          } else if (ev.Action === "start") this.add(id).catch(() => {});
          else if (["die", "destroy"].includes(ev.Action)) this.remove(id).catch(() => {});
        }
      });
      res.on("end", () => restart(1000));
      res.on("error", () => restart(2000));
      this.reconcile().catch(() => {}).then(ready);
    });
    req.on("error", () => { restart(2000); ready?.(); });
    const cycle = this.cycle = setTimeout(() => restart(0), 30000);
    this.req = req;
    // Ends this stream without starting the next one.
    this.unwatch = () => { again = true; clearTimeout(cycle); clearTimeout(next); req.destroy(); };
  }

  // After the VM's connections have ended: listen again now, and not when the
  // old stream notices. Resolves when no container start can be missed.
  rewatch() {
    this.unwatch?.();
    return new Promise(resolve => this.watch(resolve));
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.cycle);
    this.req?.destroy();
    for (const id of [...this.byContainer.keys()]) await this.remove(id);
  }
}

// The port of the Docker API on this computer: 2375 unless --port gives another. A command after
// "--" gets the address in DOCKER_HOST, so it can have any free port when 2375 is taken.
export async function apiPort({ given, bind, command, check = hostPortProblem }) {
  const port = Number(given ?? 2375), reason = port && await check(port, "tcp", bind);
  if (!reason) return { port, usual: port };
  if (reason !== "EADDRINUSE") return { problem: `cannot listen on ${bind}:${port}: ${reason}. Check --bind and --port.` };
  if (given === undefined && command) return { port: 0, usual: port, note: `port ${port} is in use, so the command gets a free one in DOCKER_HOST` };
  return { problem: `port ${port} is in use, perhaps by another tinydock or Docker. Choose another with --port, or --port 0 for a free one.` };
}
