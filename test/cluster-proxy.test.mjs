import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { dockerClient } from "../lib/docker-proxy.mjs";
import { startClusterProxy } from "../lib/cluster/proxy.mjs";

// Enough of a Docker API to see what each VM was asked to do.
async function fakeDocker(t, number, containers = []) {
  const created = [], seen = [], images = new Set(["app"]);
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const pathname = new URL(req.url, "http://x").pathname.replace(/^\/v[\d.]+/, ""), target = `${req.method} ${pathname}`;
    seen.push(target);
    const reply = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(value && JSON.stringify(value));
    if (target === "GET /containers/json") return reply(200, containers);
    if (target === "POST /containers/create") {
      const name = new URL(req.url, "http://x").searchParams.get("name"), Id = `${number}-${name}`;
      created.push({ name, ...JSON.parse(text) });
      containers.push({ Id, Names: ["/" + name], Created: containers.length, Mounts: [] });
      return reply(201, { Id });
    }
    const [, kind, id, action] = pathname.split("/");
    if (kind === "containers") {
      const found = containers.find(({ Id, Names }) => Id === id || Names[0] === "/" + id);
      if (!found) return reply(404, { message: "No such container" });
      return action === "exec" ? reply(201, { Id: "exec" + number }) : reply(200, { Id: found.Id, vm: number });
    }
    if (kind === "exec") return reply(200, { vm: number });
    if (kind === "images") {
      if (id === "load") { images.add(text); return reply(200, {}); }
      if (!images.has(id)) return reply(404, { message: "No such image" });
      return action === "get" ? res.end(id) : reply(200, { Id: id });
    }
    if (target === "POST /networks/create") return reply(201, JSON.parse(text));
    if (kind === "volumes") return req.method === "DELETE" ? reply(204) : reply(201, { Name: JSON.parse(text).Name });
    reply(404, { message: target });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, created, seen, images };
}

async function cluster(t, ...saved) {
  const vms = [await fakeDocker(t, 1, saved[0]), await fakeDocker(t, 2, saved[1])];
  const proxy = await startClusterProxy({ nodes: vms.map(({ port }) => ({ port })) });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const docker = dockerClient(proxy.address().port);
  const create = (name, config) => docker("POST", `/v1.50/containers/create?name=${name}`, { Image: "app", ...config });
  const names = () => vms.map(({ created }) => created.map(({ name }) => name));
  return { vms, docker, create, names };
}

test("containers created at the same moment are spread over the VMs", async t => {
  const { docker, create, names } = await cluster(t);
  await Promise.all(["a", "b", "c", "d"].map(name => create(name)));
  assert.deepEqual(names().map(list => list.length), [2, 2]);
  const { json: list } = await docker("GET", "/containers/json");
  assert.deepEqual(list.map(({ Names }) => Names[0]).sort(), ["/a", "/b", "/c", "/d"]);
  assert.equal((await docker("GET", "/containers/json?limit=1")).json.length, 1);
  const vm = 1 + names().findIndex(list => list.includes("d"));
  assert.equal((await docker("GET", "/containers/d/json")).json.vm, vm);
  const { json: { Id } } = await docker("POST", "/containers/d/exec", {});
  assert.equal((await docker("POST", `/exec/${Id}/start`, {})).json.vm, vm);
  assert.equal((await docker("GET", "/containers/missing/json")).status, 404);
});

test("containers that share data or a namespace stay together", async t => {
  const { docker, create, names } = await cluster(t,
    [{ Id: "1-old", Names: ["/old"], Created: 0, Mounts: [] }],
    [{ Id: "2-db", Names: ["/db"], Created: 0, Mounts: [{ Type: "volume", Name: "saved" }] }]);
  await create("backup", { HostConfig: { Binds: ["saved:/data"] } });
  await create("sidecar", { HostConfig: { NetworkMode: "container:db" } });
  await create("mounted", { HostConfig: { Mounts: [{ Type: "volume", Source: "saved", Target: "/data" }] } });
  assert.deepEqual(names(), [[], ["backup", "sidecar", "mounted"]]);
  const mixed = await create("mixed", { HostConfig: { VolumesFrom: ["old"], NetworkMode: "container:db" } });
  assert.equal(mixed.status, 500);
  assert.match(mixed.json.message, /different VMs/);
  assert.equal((await docker("DELETE", "/volumes/saved")).status, 204);
  await create("free", { HostConfig: { Binds: ["saved:/data"] } });
  assert.deepEqual(names()[0], ["free"]);
});

test("networks reach across VMs and images follow their containers", async t => {
  const { vms, docker, create, names } = await cluster(t);
  const network = await docker("POST", "/networks/create", { Name: "app_default", Driver: "bridge", Labels: { project: "app" },
    Options: { "com.docker.network.bridge.name": "br1" } });
  assert.deepEqual(network.json, { Name: "app_default", Driver: "overlay", Labels: { project: "app" }, Attachable: true, EnableIPv6: false });
  assert.ok(!vms[1].seen.includes("POST /networks/create"));
  vms[0].images.add("built");
  await create("one", { Image: "built" });
  await create("two", { Image: "built" });
  assert.deepEqual(names(), [["one"], ["two"]]);
  assert.ok(vms[1].images.has("built"));
});
