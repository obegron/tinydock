// Mirror published container ports onto the host: when a container starts with
// -p/-P, forward host 127.0.0.1:<HostPort> -> vm:<HostPort> through the relay,
// and drop the rule when it stops. Testcontainers and friends read the mapped
// port from the API and connect to DOCKER_HOST's address, so this just works.
import http from "node:http";

export class AutoForward {
  constructor({ relay, vmIp, upstreamPort, bind = "127.0.0.1", portMap = new Map(), log }) {
    Object.assign(this, { relay, vmIp, upstreamPort, bind, portMap, log });
    this.retry = new Set();
    this.byContainer = new Map(); // id -> [{ruleId, port, proto}]
  }

  async start() {
    if (this.portMap.size) {
      await this.reconcile();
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

  async add(id) {
    if (this.stopped || (this.byContainer.has(id) && !this.retry.has(id))) return;
    this.retry.delete(id);
    const rules = this.byContainer.get(id) || [];
    this.byContainer.set(id, rules); // claim it now: events and reconcile can race
    const info = await this.get(`/containers/${id}/json`).catch(() => null);
    if (!info) { if (this.byContainer.get(id) === rules) this.retry.add(id); return; } // retried at next reconcile
    const ports = info?.NetworkSettings?.Ports || {};
    const want = new Map();
    for (const [key, bindings] of Object.entries(ports)) {
      const proto = key.split("/")[1] || "tcp";
      if (proto !== "tcp" && proto !== "udp") continue;
      for (const b of bindings || []) if (b.HostPort) want.set(`${b.HostPort}/${proto}`, { port: Number(b.HostPort), proto });
    }
    for (const { port: guestPort, proto } of want.values()) {
      if (rules.some(r => r.guestPort === guestPort && r.proto === proto)) continue;
      const port = this.portMap.get(guestPort) ?? guestPort;
      try {
        const r = await this.relay.api("POST", "/api/rules", {
          type: "port", vm: this.vmIp, port: guestPort, protocols: [proto], host_port: port, bind_address: this.bind,
        });
        if (this.byContainer.get(id) !== rules) { await this.relay.unforward(r.id); return; } // removed meanwhile
        rules.push({ ruleId: r.id, port, guestPort, proto });
        this.log?.(`forward ${this.bind}:${port}/${proto} -> ${info.Name?.slice(1) || id.slice(0, 12)}`);
      } catch (e) {
        if (this.byContainer.get(id) === rules) this.retry.add(id);
        this.log?.(`cannot forward ${port}/${proto}: ${e.message}`);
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
