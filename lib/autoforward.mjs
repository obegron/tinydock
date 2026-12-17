// Mirror published container ports onto the host: when a container starts with
// -p/-P, forward host 127.0.0.1:<HostPort> -> vm:<HostPort> through the relay,
// and drop the rule when it stops. Testcontainers and friends read the mapped
// port from the API and connect to DOCKER_HOST's address, so this just works.
import http from "node:http";

export class AutoForward {
  // targets: container ID -> Map(published VM port -> VM port to forward to
  // instead), for warm connections captured with that container.
  constructor({ relay, vmIp, upstreamPort, bind = "127.0.0.1", portMap = new Map(), targets = new Map(), log }) {
    Object.assign(this, { relay, vmIp, upstreamPort, bind, portMap, targets, log });
    this.retry = new Set();
    this.byContainer = new Map(); // id -> [{ruleId, port, proto}]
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
    }
    this.watch();
  }

  // Bring the rules in line with the running containers (missed events, restarts).
  async reconcile() {
    const list = await this.get("/containers/json");
    if (!list) return;
    const running = new Set(list.map((c) => c.Id));
    for (const id of [...this.byContainer.keys()]) if (!running.has(id)) await this.remove(id);
    for (const id of running) await this.add(id);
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
    function publish(port, proto) {
      if (port && (proto === "tcp" || proto === "udp")) want.set(`${port}/${proto}`, { port: Number(port), proto });
    }
    let name;
    if (Array.isArray(summary?.Ports)) {
      name = summary.Names?.[0];
      for (const p of summary.Ports) publish(p.PublicPort, p.Type);
    } else {
      const info = await this.get(`/containers/${id}/json`).catch(() => null);
      if (!info) { if (this.byContainer.get(id) === rules) this.retry.add(id); return; }
      name = info.Name;
      for (const [key, bindings] of Object.entries(info.NetworkSettings?.Ports || {})) {
        const proto = key.split("/")[1] || "tcp";
        for (const b of bindings || []) publish(b.HostPort, proto);
      }
    }
    const pending = [], wanted = [];
    for (const { port, proto } of want.values()) {
      if (rules.some(r => r.guestPort === port && r.proto === proto)) continue;
      const target = proto === "tcp" ? this.targets.get(id)?.get(port) : undefined;
      pending.push({
        type: "port", vm: this.vmIp, port: target ?? port, protocols: [proto],
        host_port: this.portMap.get(port) ?? port, bind_address: this.bind,
      });
      wanted.push(port);
    }
    const limit = 256; // Maximum atomic batch accepted by rootlessRelay.
    for (let i = 0; i < pending.length; i += limit) {
      if (this.byContainer.get(id) !== rules) return;
      const batch = pending.slice(i, i + limit);
      let created;
      try {
        created = await this.relay.api("POST", "/api/rules", batch);
      } catch (e) {
        if (this.byContainer.get(id) === rules) this.retry.add(id);
        this.log?.(`cannot forward ports for ${id}: ${e.message}`);
        if (summary && this.portMap.size) throw e;
        continue;
      }
      if (this.byContainer.get(id) !== rules) {
        await Promise.all(created.map(r => this.relay.unforward(r.id)));
        return;
      }
      for (const [j, { id: ruleId }] of created.entries()) {
        const { host_port: port, protocols: [proto] } = batch[j];
        const guestPort = wanted[i + j];
        rules.push({ ruleId, port, guestPort, proto });
        this.log?.(`forward ${this.bind}:${port}/${proto} -> ${name?.slice(1) || id.slice(0, 12)}`);
      }
    }
  }

  async remove(id) {
    const rules = this.byContainer.get(id);
    if (!rules) return;
    this.retry.delete(id);
    this.byContainer.delete(id);
    for (const r of rules) {
      await this.relay.unforward(r.ruleId);
      this.log?.(`unforward ${this.bind}:${r.port}/${r.proto}`);
    }
  }

  // The relay drops guest connections after 45 s without traffic, which would
  // silently kill an idle event stream. So the stream is recycled every 30 s,
  // and each new stream starts with a reconcile to cover the gap.
  watch() {
    if (this.stopped) return;
    let again = false;
    const restart = (ms) => {
      if (again || this.stopped) return;
      again = true;
      clearTimeout(cycle);
      req.destroy();
      setTimeout(() => this.watch(), ms);
    };
    const filters = encodeURIComponent(JSON.stringify({ type: ["container"], event: ["start", "die", "destroy"] }));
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
          const id = ev.id || ev.Actor?.ID;
          if (ev.Action === "start") this.add(id).catch(() => {});
          else this.remove(id).catch(() => {});
        }
      });
      res.on("end", () => restart(1000));
      res.on("error", () => restart(2000));
      this.reconcile().catch(() => {});
    });
    req.on("error", () => restart(2000));
    const cycle = this.cycle = setTimeout(() => restart(0), 30000);
    this.req = req;
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.cycle);
    this.req?.destroy();
    for (const id of [...this.byContainer.keys()]) await this.remove(id);
  }
}
