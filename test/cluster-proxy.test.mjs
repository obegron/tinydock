import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { dockerClient } from "../lib/docker-proxy.mjs";
import { clusterDisks } from "../lib/cluster/cluster.mjs";
import { hostPaths } from "../lib/host-paths.mjs";
import { startClusterProxy } from "../lib/cluster/proxy.mjs";

// Enough of a Docker API to see what each VM was asked to do.
async function fakeDocker(t, number, containers = [], mounts = false) {
  const created = [], seen = [], tasks = [], images = new Set(["app"]), volumes = new Map(), ids = {}, times = {}, fail = {};
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const pathname = new URL(req.url, "http://x").pathname.replace(/^\/v[\d.]+/, ""), target = `${req.method} ${pathname}`;
    seen.push(target);
    const reply = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(value && JSON.stringify(value));
    for (const [what, step] of Object.entries(fail)) if (target.startsWith(what) && await step()) return reply(500, { message: "no space left" });
    if (target === "GET /containers/json") return reply(200, containers);
    if (target === "POST /containers/create") {
      const name = new URL(req.url, "http://x").searchParams.get("name"), Id = `${number}-${name}`;
      created.push({ name, ...JSON.parse(text) });
      // Docker makes the volumes, and takes its time.
      await new Promise(resolve => setTimeout(resolve, 30));
      for (const bind of created.at(-1).HostConfig?.Binds ?? []) {
        const [Name] = bind.split(":");
        if (!Name.startsWith("/") && !volumes.has(Name)) volumes.set(Name, { Name, Driver: "local" });
      }
      containers.push({ Id, Names: ["/" + name], Created: containers.length, HostConfig: created.at(-1).HostConfig });
      return reply(201, { Id });
    }
    if (target === "GET /system/df") return reply(200, { LayersSize: 10 * number, Images: [{ Id: "app" }], Volumes: [...volumes.values()], BuildCache: null, ImageUsage: { TotalCount: 1, Items: number === 1 ? null : [{ Id: "app" }] } });
    const [, kind, id, action] = pathname.split("/");
    if (kind === "commit") return reply(201, { Id: `from ${number}` });
    if (kind === "containers") {
      if (id === "prune") return reply(200, { ContainersDeleted: number === 1 ? ["abc"] : null, SpaceReclaimed: number });
      const found = containers.find(({ Id }) => Id === id) ?? containers.find(({ Names }) => Names[0] === "/" + id) ?? containers.find(({ Id }) => Id.startsWith(id));
      if (!found) return reply(404, { message: "No such container" });
      if (req.method === "DELETE") { containers.splice(containers.indexOf(found), 1); return reply(204); }
      if (action === "start") return reply(204);
      if (action === "rename") { found.Names = ["/" + new URL(req.url, "http://x").searchParams.get("name")]; return reply(204); }
      return action === "exec" ? reply(201, { Id: "exec" + number }) : reply(200, { Id: found.Id, Name: found.Names[0], vm: number, HostConfig: found.HostConfig });
    }
    if (kind === "exec") return reply(200, { vm: number });
    if (kind === "images") {
      if (id === "json") return reply(200, [...images].map(name => ({ Id: ids[name] ?? name, RepoTags: [name] })));
      if (id === "load") {
        const [name, Id = name] = text.split("@");
        images.add(name);
        ids[name] = Id;
        delete times[name];
        return reply(200, { stream: `Loaded image: ${name}\n` });
      }
      if (!images.has(id)) return reply(404, { message: "No such image" });
      if (action === "tag") { times[id] = new Date().toISOString(); return reply(201); }
      return action === "get" ? res.end(`${id}@${ids[id] ?? id}`) : reply(200, { Id: ids[id] ?? id, Metadata: { LastTagTime: times[id] ?? "0001-01-01T00:00:00Z" } });
    }
    if (kind === "networks" && req.method === "DELETE") return tasks.length ? reply(403, { message: tasks.shift() }) : reply(204);
    if (target === "POST /networks/create") return reply(201, JSON.parse(text));
    if (target === "GET /volumes") return reply(200, { Volumes: [...volumes.values()] });
    if (target === "POST /volumes/create") {
      const { Name, Labels, Driver = "local", DriverOpts: Options } = JSON.parse(text);
      volumes.set(Name, { Name, Labels, Driver, Options, ...(mounts && { Mountpoint: `/volumes/${Name}/_data` }) });
      return reply(201, volumes.get(Name));
    }
    if (kind === "volumes") {
      if (!volumes.has(id)) return reply(404, { message: "no such volume" });
      return req.method === "DELETE" ? reply(204, volumes.delete(id) && undefined) : reply(200, volumes.get(id));
    }
    reply(404, { message: target });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, created, seen, tasks, images, ids, times, volumes, fail };
}

async function cluster(t, { saved = [], forwards = [], guests = [], mapMounts, change } = {}) {
  const vms = [await fakeDocker(t, 1, saved[0]), await fakeDocker(t, 2, saved[1])];
  const proxy = await startClusterProxy({ nodes: vms.map(({ port }, i) => ({ port, forwards: forwards[i], vm: guests[i] })), mapMounts, change });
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

test("a file of the VM that tinydock adds itself does not decide the VM", async t => {
  const { vms, create, names } = await cluster(t, { change: config => { (config.HostConfig ??= {}).Binds = ["/etc/ssl/ca:/etc/ssl/ca:ro"]; } });
  await Promise.all(["a", "b", "c", "d"].map(name => create(name)));
  assert.deepEqual(names().map(list => list.length), [2, 2]);
  assert.deepEqual(vms[1].created[0].HostConfig.Binds, ["/etc/ssl/ca:/etc/ssl/ca:ro"]);
});

test("containers that share a namespace stay together", async t => {
  const { create, names } = await cluster(t, { saved: [[{ Id: "1-old", Names: ["/old"], Created: 0 }], [{ Id: "2-db", Names: ["/db"], Created: 0 }]] });
  await create("sidecar", { HostConfig: { NetworkMode: "container:db" } });
  await create("free");
  assert.deepEqual(names(), [["free"], ["sidecar"]]);
  const mixed = await create("mixed", { HostConfig: { VolumesFrom: ["old"], NetworkMode: "container:db" } });
  assert.equal(mixed.status, 500);
  assert.match(mixed.json.message, /different VMs/);
  // Paths inside a VM are on the first one. The shared folder is everywhere.
  await create("paths", { HostConfig: { Binds: ["/srv:/srv"] } });
  await create("shared", { HostConfig: { Binds: ["/mnt/host/app:/app"] } });
  assert.deepEqual(names(), [["free", "paths"], ["sidecar", "shared"]]);
});

test("a volume exists only on the VM of its containers", async t => {
  const { vms, docker, create, names } = await cluster(t);
  const where = name => vms.map(({ volumes }) => volumes.has(name));
  const labels = { project: "app" }, volume = { Name: "data", Labels: labels, DriverOpts: { type: "tmpfs" } };
  for (const Name of ["data", "logs"]) assert.deepEqual((await docker("POST", "/volumes/create", { ...volume, Name })).json.Labels, labels);
  await create("first");
  await create("db", { HostConfig: { Binds: ["data:/data", "logs:/logs"] } });
  assert.deepEqual(names(), [["first"], ["db"]]);
  assert.deepEqual([where("data"), where("logs")], [[false, true], [false, true]]);
  assert.deepEqual(vms[1].volumes.get("data"), { Name: "data", Labels: labels, Driver: "local", Options: { type: "tmpfs" } });

  // It stays there without containers, also for another proxy.
  await docker("DELETE", "/containers/db");
  assert.deepEqual((await docker("POST", "/volumes/create", volume)).json.Name, "data");
  assert.deepEqual(where("data"), [false, true]);
  await create("second");
  const other = await startClusterProxy({ nodes: vms.map(({ port }) => ({ port })) });
  t.after(() => { other.closeAllConnections(); other.close(); });
  for (const name of ["db2", "backup"]) {
    await dockerClient(other.address().port)("POST", `/containers/create?name=${name}`, { Image: "app",
      HostConfig: { Mounts: [{ Type: "volume", Source: "data", Target: "/data" }] } });
  }
  assert.deepEqual(names()[1].slice(-2), ["db2", "backup"]);
  assert.deepEqual((await docker("GET", "/volumes")).json.Volumes.map(({ Name }) => Name).sort(), ["data", "logs"]);
  assert.equal((await docker("GET", "/volumes/data")).status, 200);
  assert.equal((await docker("DELETE", "/volumes/data")).status, 204);
  assert.deepEqual(where("data"), [false, false]);
});

test("a start is refused when the port is taken, and a --rm container goes away", async t => {
  const forwards = [{ portProblem: async () => null }, { portProblem: async () => "Port 80 is in use" }];
  const { docker, create } = await cluster(t, { forwards });
  await create("web");
  await create("clash", { HostConfig: { AutoRemove: true } });
  assert.equal((await docker("POST", "/containers/web/start")).status, 204);
  const refused = await docker("POST", "/containers/clash/start");
  assert.equal(refused.status, 500);
  assert.equal(refused.json.message, "Port 80 is in use");
  assert.equal((await docker("GET", "/containers/clash/json")).status, 404);
});

test("the disks in a directory decide the size of the cluster", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-cluster-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = nodes => clusterDisks(dir, nodes).map(file => path.basename(file));
  assert.deepEqual(names(), ["vm1.img", "vm2.img"]);
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, `vm${n}.img`), "");
  assert.equal(names().length, 3);
  assert.equal(names(4).length, 4);
  assert.throws(() => names(2), /cannot shrink/);
  fs.rmSync(path.join(dir, "vm2.img"));
  assert.throws(() => names(), /no vm2.img/);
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

  // A new build has the same name. The old copy must not run.
  Object.assign(vms[0].ids, { built: "second" });
  vms[0].times.built = "2026-12-27T12:00:00Z";
  assert.deepEqual((await docker("GET", "/images/json")).json.filter(({ RepoTags }) => RepoTags.includes("built")).map(({ Id }) => Id), ["second"]);
  await create("three", { Image: "built" });
  await create("four", { Image: "built" });
  assert.equal(vms[1].ids.built, "second");
  const loads = () => vms.map(({ seen }) => seen.filter(one => one === "POST /images/load").length);
  assert.deepEqual(loads(), [0, 2]);

  // docker commit can make the latest one on another VM
  Object.assign(vms[1].ids, { built: "third" });
  vms[1].times.built = "2026-12-27T12:01:00Z";
  assert.equal((await docker("GET", "/images/built/json")).json.Id, "third");
  await create("five", { Image: "built" });
  await create("six", { Image: "built" });
  assert.equal(vms[0].ids.built, "third");
  assert.deepEqual(loads(), [1, 2]);

  // All that have it get the new name, and a removed name is gone everywhere.
  vms.forEach(({ seen }) => { seen.length = 0; });
  await docker("POST", "/images/built/tag?repo=other&tag=1");
  assert.ok(vms.every(({ seen }) => seen.includes("POST /images/built/tag")));
});

test("a new container avoids a busy or full VM", async t => {
  // CPU ticks before and after, the load average, and RAM in KiB.
  const guest = (busy, average, available) => ({ run: async () => ({ rc: 0, output:
    `cpu  500 0 0 900 0 0 0 0 0 0\ncpu  ${500 + busy} 0 0 ${1000 - busy} 0 0 0 0 0 0\n${average} 0.10 0.05 1/90 1234\n1000\n${available}\n` }) });
  const old = (vm, n) => Array.from({ length: n }, (_, i) => ({ Id: `${vm}-old${i}`, Names: [`/old${vm}${i}`], Created: 0 }));
  for (const [guests, saved, expected] of [
    [[guest(100, "1.90", 900), guest(5, "0.05", 900)], [old(1, 1), old(2, 4)], [[], ["new"]]],
    [[guest(2, "0.02", 90), guest(90, "0.90", 900)], [old(1, 1), old(2, 4)], [[], ["new"]]],
    [[guest(30, "0.30", 900), guest(5, "0.05", 900)], [old(1, 1), old(2, 2)], [["new"], []]],
    // The load average is still high from work that has ended.
    [[guest(1, "3.80", 900), guest(5, "0.05", 900)], [old(1, 1), old(2, 2)], [["new"], []]],
  ]) {
    const { create, names } = await cluster(t, { guests, saved });
    await create("new");
    assert.deepEqual(names(), expected);
  }
});

test("a container that mounts the shared folder can run on every VM", async t => {
  const { vms, create, names } = await cluster(t, { mapMounts: hostPaths("/home/me/shop", { windows: false }) });
  await create("first");
  await create("second", { HostConfig: { Binds: ["/home/me/shop/conf:/conf"] } });
  assert.deepEqual(names(), [["first"], ["second"]]);
  assert.deepEqual(vms[1].created[0].HostConfig.Binds, ["/mnt/host/conf:/conf"]);
});

test("a container that asks for Docker's socket reaches all VMs", async t => {
  const { vms, create, names } = await cluster(t, { mapMounts: hostPaths("/", { windows: false }) });
  await create("first");
  await create("proxy", { HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:ro", "data:/data"],
    Mounts: [{ Type: "bind", Source: "/run/docker.sock", Target: "/s" }, { Type: "volume", Source: "/run/docker.sock" }] } });
  assert.deepEqual(names(), [["first"], ["proxy"]]);
  const { Binds, Mounts } = vms[1].created[0].HostConfig;
  assert.deepEqual(Binds, ["/run/tinydock/docker.sock:/var/run/docker.sock:ro", "data:/data"]);
  assert.deepEqual(Mounts.map(({ Source }) => Source), ["/run/tinydock/docker.sock", "/run/docker.sock"]);
});

test("a network is removed when the swarm has noticed that its containers are gone", async t => {
  const { vms: [manager], docker, create } = await cluster(t);
  const busy = "rpc error: network n is in use by task t", tries = () => manager.seen.filter(target => target === "DELETE /networks/n").length;
  manager.tasks.push(busy, busy);
  assert.equal((await docker("DELETE", "/v1.50/networks/n")).status, 204);
  assert.equal(tries(), 3);
  await create("web");
  manager.tasks.push(busy);
  const refused = await docker("DELETE", "/v1.50/networks/n");
  assert.deepEqual([refused.status, refused.json.message, tries()], [403, busy, 4]);
});

test("VMs join and leave while the cluster runs", async t => {
  const vms = [await fakeDocker(t, 1), await fakeDocker(t, 2)], third = await fakeDocker(t, 3);
  const nodes = vms.map(({ port }) => ({ port }));
  const proxy = await startClusterProxy({ nodes });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const { port } = proxy.address(), docker = dockerClient(port);
  const create = (name, HostConfig) => docker("POST", `/containers/create?name=${name}`, { Image: "app", HostConfig });
  const numbers = async () => (await docker("GET", "/containers/json")).json.map(({ Names, VM }) => `${Names[0]} ${VM}`).sort();

  await create("a");
  await create("db", { Binds: ["data:/data"] });
  vms[1].volumes.set("data", { Name: "data" });
  const added = { port: third.port, number: 3 };
  proxy.addNode(added);
  await create("c");
  assert.deepEqual(await numbers(), ["/a 1", "/c 3", "/db 2"]);

  // What is on a VM that is shut down is not created a second time.
  await proxy.removeNode(nodes[1], { keep: true });
  assert.deepEqual(await numbers(), ["/a 1", "/c 3"]);
  for (const [name, config] of [["db"], ["other", { Binds: ["data:/data"] }]]) {
    const refused = await create(name, config);
    assert.equal(refused.status, 500);
    assert.match(refused.json.message, /VM 2, which is shut down/);
  }
  assert.equal((await docker("POST", "/volumes/create", { Name: "data" })).status, 500);
  proxy.addNode(nodes[1]);
  assert.deepEqual(await numbers(), ["/a 1", "/c 3", "/db 2"]);
  await create("other", { Binds: ["data:/data"] });
  assert.equal(vms[1].created.at(-1).name, "other");

  // Data in RAM is gone, so its names are free.
  await proxy.removeNode(added, { keep: false });
  assert.equal((await create("c")).status, 201);
});

test("a name is never taken for the beginning of another container's ID", async t => {
  const one = (Id, name) => ({ Id, Names: ["/" + name], Created: 1 }), saved = [[one("db01", "web"), one("fe1", "x")], [one("77", "db"), one("fe2", "y")]];
  const { docker } = await cluster(t, { saved });
  assert.equal((await docker("DELETE", "/containers/db?force=1")).status, 204);
  assert.deepEqual(saved.map(list => list.map(({ Names }) => Names[0])), [["/web", "/x"], ["/y"]]);
  const both = await docker("DELETE", "/containers/fe");
  assert.equal(both.status, 400);
  assert.match(both.json.message, /multiple IDs/);
  assert.equal((await docker("DELETE", "/containers/db0")).status, 204, "the beginning of an ID");

  assert.equal((await docker("GET", "/containers/json?limit=-1")).json.length, 2, "docker ps -a asks so");
  assert.equal((await docker("POST", "/commit?container=y&repo=x")).json.Id, "from 2");
  assert.equal((await docker("POST", "/containers/y/rename?name=x")).status, 409);
  assert.equal((await docker("POST", "/containers/y/rename?name=z")).status, 204);
  assert.deepEqual((await docker("POST", "/containers/prune")).json, { ContainersDeleted: ["abc"], SpaceReclaimed: 3 });
});

test("names on a paused VM are not free, and one that is lost can still be taken out", async t => {
  const vms = [await fakeDocker(t, 1), await fakeDocker(t, 2, [{ Id: "1", Names: ["/db"], Created: 1 }])];
  vms[1].volumes.set("data", { Name: "data" });
  const nodes = vms.map(({ port }) => ({ port, vm: { paused: false, run: async () => ({ output: "" }) } })), proxy = await startClusterProxy({ nodes });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const docker = dockerClient(proxy.address().port), create = (name, HostConfig) => docker("POST", `/containers/create?name=${name}`, { Image: "app", HostConfig });
  await proxy.pausing([nodes[1]], () => { nodes[1].vm.paused = true; });
  assert.match((await create("db")).json.message, /VM 2, which is paused/);
  assert.match((await create("other", { Binds: ["data:/data"] })).json.message, /volume data is on VM 2, which is paused/);
  nodes[1].vm.paused = false;
  nodes[1].docker = async () => { throw new Error("no answer"); };
  await proxy.removeNode(nodes[1], { keep: true });
  assert.match((await create("db")).json.message, /VM 2, which is shut down/);
  assert.equal((await docker("GET", "/containers/json")).status, 200);
});

test("containers that are created at the same moment share a new volume, and no name", async t => {
  const { vms, docker, create } = await cluster(t);
  // Different numbers of containers, so that the next ones would go to different VMs.
  const made = await Promise.all([create("a", { HostConfig: { Binds: ["data:/data"] } }), create("b", { HostConfig: { Binds: ["data:/data"] } }), create("c"), create("d"),
    docker("POST", "/volumes/create", { Name: "data" })]);
  assert.deepEqual(made.map(({ status }) => status), [201, 201, 201, 201, 201]);
  assert.equal(vms.filter(({ volumes }) => volumes.has("data")).length, 1);
  assert.equal((await docker("GET", "/volumes")).json.Volumes.length, 1);
  const [a, b] = ["a", "b"].map(one => vms.findIndex(({ created }) => created.some(({ name }) => name === one)));
  assert.equal(a, b);

  const same = await Promise.all([create("x"), create("/x"), create("y")]);
  assert.deepEqual(same.map(({ status }) => status).sort(), [201, 201, 409]);
  assert.match(same.find(({ status }) => status === 409).json.message, /"\/x" is already in use/);
  const renamed = await Promise.all([docker("POST", "/containers/c/rename?name=z"), docker("POST", "/containers/d/rename?name=z"), create("z")]);
  assert.equal(renamed.filter(({ status }) => status === 409).length, 2, JSON.stringify(renamed));
  // The names are free again.
  await docker("DELETE", "/containers/x");
  assert.equal((await create("x")).status, 201);
});

test("the disk use and the images of all VMs", async t => {
  const { vms, docker } = await cluster(t);
  vms[1].volumes.set("data", { Name: "data", Labels: { "tinydock.unplaced": "1" } });
  const { json } = await docker("GET", "/system/df");
  assert.deepEqual([json.LayersSize, json.Images.length, json.Volumes.length, json.BuildCache, json.ImageUsage], [30, 2, 1, null, { TotalCount: 2, Items: [{ Id: "app" }] }]);
  vms[1].images.add("app:two"); vms[1].ids["app:two"] = "app";
  const images = (await docker("GET", "/images/json")).json;
  assert.deepEqual(images.map(({ Id, RepoTags }) => [Id, RepoTags]), [["app", ["app", "app:two"]]]);
});

test("a name on a paused VM is not the beginning of an ID elsewhere", async t => {
  const one = (Id, name) => ({ Id, Names: ["/" + name], Created: 1 }), saved = [[one("c7090ab", "web")], [one("fe2", "c7090")]];
  const vms = [await fakeDocker(t, 1, saved[0]), await fakeDocker(t, 2, saved[1])];
  const nodes = vms.map(({ port }) => ({ port, vm: { paused: false, run: async () => ({ output: "" }) } })), proxy = await startClusterProxy({ nodes });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const docker = dockerClient(proxy.address().port);
  await proxy.pausing([nodes[1]], () => { nodes[1].vm.paused = true; });
  const refused = await docker("DELETE", "/containers/c7090");
  assert.match(refused.json.message, /VM 2, which is paused/);
  assert.equal(saved[0].length, 1);
  assert.equal((await docker("DELETE", "/containers/web")).status, 204);
  nodes[1].vm.paused = false;
  assert.equal((await docker("DELETE", "/containers/c7090")).status, 204);
  assert.deepEqual(saved, [[], []]);
});

// Two VMs that can be paused. files: what is on the first one
async function machines(t, saved = []) {
  const vms = [await fakeDocker(t, 1, saved[0], true), await fakeDocker(t, 2, saved[1], true)], files = new Set();
  const run = async script => {
    const [, file] = /'(\/volumes\/.*?)'/.exec(script) ?? [];
    if (file && /^: >/.test(script)) files.add(file);
    return { rc: 0, output: file ? files.has(file) ? "placed\n" : "waiting\n" : "" };
  };
  const nodes = vms.map(({ port }) => ({ port, vm: { paused: false, run } })), open = async () => {
    const proxy = await startClusterProxy({ nodes: nodes.map(node => ({ ...node })) });
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });
    return dockerClient(proxy.address().port);
  };
  const proxy = await startClusterProxy({ nodes }), docker = dockerClient(proxy.address().port);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  return { vms, nodes, proxy, docker, files, open, create: (name, Binds, rest, signal) => docker("POST", `/containers/create?name=${name}`, { Image: "app", HostConfig: { Binds }, ...rest }, signal) };
}

test("nothing is removed while a VM cannot say whether the name is there", async t => {
  const one = (Id, name) => ({ Id, Names: ["/" + name], Created: 1 }), saved = [[one("11111aa", "web")], [one("22", "11111")]];
  const { vms, docker, create } = await machines(t, saved);
  vms[1].fail["GET /containers/11111"] = vms[1].fail["GET /volumes/data"] = () => true;
  const refused = await docker("DELETE", "/containers/11111");
  assert.deepEqual([refused.status, refused.json.message], [500, "tinydock: VM 2 cannot say whether it has that: no space left"]);
  assert.equal((await create("11111")).status, 500);
  assert.equal((await create("x", ["data:/data"])).status, 500);
  assert.deepEqual(saved.map(list => list.length), [1, 1]);
  assert.equal((await docker("DELETE", "/containers/web")).status, 204, "a name that one VM has for sure");
  assert.ok(vms[0].seen.includes("DELETE /containers/11111aa"), "by its ID");
});

test("a container that is created while a VM is being paused is known afterwards", async t => {
  const saved = [[{ Id: "abcde00", Names: ["/db"], Created: 1 }], []], { vms, nodes, proxy, docker, create } = await machines(t, saved);
  vms[1].volumes.set("pin", { Name: "pin" });
  const going = Promise.withResolvers(), image = Promise.withResolvers();
  vms[1].fail["GET /images/app/json"] = () => { going.resolve(); return image.promise; };
  const created = create("abcde", ["pin:/data"]);
  await going.promise;
  await proxy.pausing([nodes[1]], () => { nodes[1].vm.paused = true; });
  assert.match((await docker("DELETE", "/containers/abcde")).json.message, /VM 2, which is paused/);
  nodes[1].vm.paused = false;
  image.resolve(false);
  assert.equal((await created).status, 201);
  // One that asks while the other VM is on its way to be paused waits, and is then refused.
  let late;
  await proxy.pausing([nodes[1]], async () => { late = create("late", ["pin:/data"]); await new Promise(resolve => setTimeout(resolve, 50)); nodes[1].vm.paused = true; });
  assert.match((await late).json.message, /volume pin is on VM 2, which is paused/);
  // Docker there has not said what it has.
  nodes[1].vm.paused = false;
  vms[1].fail["GET /containers/json"] = () => true;
  await proxy.pausing([nodes[1]], () => { nodes[1].vm.paused = true; });
  assert.match((await docker("DELETE", "/containers/abc")).json.message, /can also be a name on VM 2/);
  assert.equal(saved[0].length, 1);
  assert.equal((await docker("DELETE", "/containers/db")).status, 204);
});

test("a volume stays where it is when its first container comes there", async t => {
  const { vms, docker, create, files, open } = await machines(t);
  const volume = { Name: "keep", Labels: { project: "a" } };
  await docker("POST", "/volumes/create", volume);
  vms[0].fail["POST /volumes/create"] = vms[0].fail["DELETE /volumes"] = () => true;
  assert.equal((await create("first", ["keep:/data", "/tmp:/x"])).status, 201);
  assert.deepEqual((await docker("GET", "/volumes/keep")).json.Labels, volume.Labels);
  assert.deepEqual([...files], ["/volumes/keep/_data/../tinydock-placed"]);
  // It holds data now, and stays there for another tinydock too, also without its container.
  await docker("DELETE", "/containers/first");
  await create("busy");
  const other = await open();
  assert.equal((await other("POST", "/containers/create?name=second", { Image: "app", HostConfig: { Binds: ["keep:/data"] } })).status, 201);
  assert.equal(vms[0].created.at(-1).name, "second");
  // Nobody knows what those of other drivers hold.
  delete vms[0].fail["POST /volumes/create"];
  await docker("POST", "/volumes/create", { Name: "far", Driver: "nfs" });
  assert.equal(vms[0].volumes.get("far").Labels, undefined);
});

test("a name stays taken until Docker has finished, also when the client has left", async t => {
  const { vms, docker, create } = await machines(t);
  vms[1].volumes.set("pin", { Name: "pin" });
  for (const step of ["GET /images/app/json", "POST /containers/create"]) {
    const waiting = Promise.withResolvers(), go = Promise.withResolvers(), client = new AbortController(), count = vms[0].created.length;
    vms[0].fail[step] = () => { waiting.resolve(); return go.promise; };
    const first = create("retry", ["shared:/data", "/tmp:/x"], {}, client.signal).catch(error => error.name);
    await waiting.promise;
    client.abort();
    assert.equal(await first, "AbortError");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await create("retry", ["shared:/data", "pin:/x"])).status, 409);
    delete vms[0].fail[step];
    go.resolve(false);
    await new Promise(resolve => setTimeout(resolve, 100));
    // Before Docker has it, nothing was made. Later it is there, as with Docker itself.
    assert.equal(vms[0].created.length - count, step.startsWith("GET") ? 0 : 1);
    assert.equal(vms[1].created.length, 0);
  }
  assert.equal((await docker("DELETE", "/containers/retry")).status, 204);
  assert.equal((await create("retry")).status, 201);
});

test("docker images and docker inspect agree about a name that two VMs have", async t => {
  const { vms, docker } = await machines(t);
  for (const { images, ids } of vms) { images.add("app:two"); Object.assign(ids, { app: "same", "app:two": "same" }); }
  for (const [newer, id] of [[1, "second"], [0, "first"]]) {
    vms[newer].ids.app = id;
    vms[newer].times.app = `2027-01-01T12:00:0${2 - newer}Z`;
    assert.equal((await docker("GET", "/images/app/json")).json.Id, id);
    const list = (await docker("GET", "/images/json")).json.map(({ Id, RepoTags }) => [Id, RepoTags]);
    assert.deepEqual(list.filter(([, tags]) => tags.includes("app")).map(([Id]) => Id), [id]);
    assert.ok(list.some(([Id, tags]) => Id === "same" && tags.includes("app:two")));
  }
});
