// Mirror published container ports onto the host: when a container starts with
// -p/-P, forward host 127.0.0.1:<HostPort> -> vm:<HostPort> through the relay,
// and drop the rule when it stops. Testcontainers and friends read the mapped
// port from the API and connect to DOCKER_HOST's address, so this just works.
import http from "node:http";

export class AutoForward {
  constructor({ relay, vmIp, upstreamPort, bind = "127.0.0.1", log }) {
    Object.assign(this, { relay, vmIp, upstreamPort, bind, log });
    this.byContainer = new Map(); // id -> [{ruleId, port, proto}]
  }

  async start() {
    this.watch();
    const list = await this.get("/containers/json");
    for (const c of list || []) await this.add(c.Id);
  }

  get(path) {
    return fetch(`http://127.0.0.1:${this.upstreamPort}${path}`).then((r) => (r.ok ? r.json() : null));
  }

  async add(id) {
    if (this.byContainer.has(id)) return;
    const info = await this.get(`/containers/${id}/json`);
    const ports = info?.NetworkSettings?.Ports || {};
    const want = new Map();
    for (const [key, bindings] of Object.entries(ports)) {
      const proto = key.split("/")[1] || "tcp";
      if (proto !== "tcp" && proto !== "udp") continue;
      for (const b of bindings || []) if (b.HostPort) want.set(`${b.HostPort}/${proto}`, { port: Number(b.HostPort), proto });
    }
    const rules = [];
    for (const { port, proto } of want.values()) {
      try {
        const r = await this.relay.api("POST", "/api/rules", {
          type: "port", vm: this.vmIp, port, protocols: [proto], host_port: port, bind_address: this.bind,
        });
        rules.push({ ruleId: r.id, port, proto });
        this.log?.(`forward ${this.bind}:${port}/${proto} -> ${info.Name?.slice(1) || id.slice(0, 12)}`);
      } catch (e) {
        this.log?.(`cannot forward ${port}/${proto}: ${e.message}`);
      }
    }
    this.byContainer.set(id, rules);
  }

  async remove(id) {
    const rules = this.byContainer.get(id);
    if (!rules) return;
    this.byContainer.delete(id);
    for (const r of rules) {
      await this.relay.unforward(r.ruleId);
      this.log?.(`unforward ${this.bind}:${r.port}/${r.proto}`);
    }
  }

  watch() {
    if (this.stopped) return;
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
      res.on("end", () => setTimeout(() => this.watch(), 1000));
    });
    req.on("error", () => setTimeout(() => this.watch(), 2000));
    this.req = req;
  }

  async stop() {
    this.stopped = true;
    this.req?.destroy();
    for (const id of [...this.byContainer.keys()]) await this.remove(id);
  }
}
