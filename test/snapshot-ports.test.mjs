import assert from "node:assert/strict";
import test from "node:test";
import { AutoForward } from "../lib/autoforward.mjs";
import { parsePorts, checkPorts } from "../tools/snapshot-ports.mjs";

test("parse repeated HOST:VM options and reject ambiguous assignments", () => {
  assert.deepEqual([...parsePorts(["5432:25432", "8080:80"])], [[25432, 5432], [80, 8080]]);
  for (const spec of ["", "5432", "0:80", "1:65536", "abc:80", "1:2:3", "80:0"]) {
    assert.throws(() => parsePorts([spec]), /Invalid/);
  }
  assert.throws(() => parsePorts(["80:81", "80:82"]), /Duplicate/);
  assert.throws(() => parsePorts(["80:81", "82:81"]), /Duplicate/);
});

const published = (...ports) => [{ Ports: ports.map(PublicPort => ({ PublicPort, Type: "tcp" })) }];

test("reject missing VM ports and collisions with other published ports", () => {
  const map = parsePorts(["5432:25432"]);
  assert.throws(() => checkPorts(map, published(5432)), /no container publishes/);
  assert.throws(() => checkPorts(map, published(5432, 25432)), /conflicts/);
});

test("remap only the host listener and preserve the mapping across restarts", async () => {
  const added = [], removed = [];
  const relay = {
    api(method, path, batch) {
      return batch.map(rule => ({ id: added.push([rule.host_port, rule.port, rule.protocols[0]]) }));
    },
    unforward(id) { removed.push(id); },
  };
  const forwards = new AutoForward({ relay, portMap: parsePorts(["5432:25432"]) });
  forwards.watch = () => {};
  forwards.get = async path => path === "/containers/json" ? [{ Id: "pg" }] : {
    NetworkSettings: { Ports: {
      "5432/tcp": [{ HostPort: "25432" }, { HostPort: "25432" }],
      "5432/udp": [{ HostPort: "25432" }],
      "80/tcp": [{ HostPort: "8080" }],
    } },
  };
  await forwards.start();
  await forwards.reconcile();
  await forwards.remove("pg");
  await forwards.add("pg");
  await forwards.stop();
  const expected = [[5432, 25432, "tcp"], [5432, 25432, "udp"], [8080, 8080, "tcp"]];
  assert.deepEqual(added, [...expected, ...expected]);
  assert.deepEqual(removed, [1, 2, 3, 4, 5, 6]);
});

test("restore reuses validated port summaries and reconciles changes after startup", async () => {
  const added = [], removed = [], requests = [];
  const relay = {
    api(method, path, batch) {
      return batch.map(rule => ({ id: added.push([rule.host_port, rule.port, rule.protocols[0]]) }));
    },
    unforward(id) { removed.push(id); },
  };
  const f = new AutoForward({ relay, portMap: parsePorts(["5432:25432"]) });
  f.watch = () => {};
  f.get = async path => {
    requests.push(path);
    if (path === "/containers/json") return [{ Id: "web" }, { Id: "replacement" }];
    return { NetworkSettings: { Ports: { "5432/tcp": [{ HostPort: "25432" }] } } };
  };
  await f.start([
    { Id: "pg", Names: ["/database"], Ports: [
      { PublicPort: 25432, Type: "tcp", IP: "0.0.0.0" },
      { PublicPort: 25432, Type: "tcp", IP: "::" },
      { PublicPort: 25432, Type: "udp" },
      { PrivatePort: 80, Type: "tcp" },
      { PublicPort: 1234, Type: "sctp" },
    ] },
    { Id: "web", Ports: [{ PublicPort: 8080, Type: "tcp" }] },
  ]);
  assert.deepEqual(requests, []);
  assert.deepEqual(added, [[5432, 25432, "tcp"], [5432, 25432, "udp"], [8080, 8080, "tcp"]]);
  await f.reconcile();
  assert.deepEqual(requests, ["/containers/json", "/containers/replacement/json", "/services"]);
  assert.deepEqual(removed, [1, 2]);
  assert.deepEqual(added[3], [5432, 25432, "tcp"]);
  await f.stop();
  assert.deepEqual(removed, [1, 2, 3, 4]);
});

test("retry the whole atomic batch after a failed bind", async () => {
  const calls = [];
  const relay = {
    api(method, path, batch) {
      calls.push(batch.map(rule => rule.protocols[0]));
      if (calls.length === 1) throw new Error("temporary failure");
      return batch.map((_, id) => ({ id }));
    },
    unforward() {},
  };
  const f = new AutoForward({ relay, portMap: parsePorts(["80:8080"]) });
  f.watch = () => {};
  f.get = async p => p === "/containers/json" ? [{ Id: "web" }] : {
    NetworkSettings: { Ports: { "80/tcp": [{ HostPort: "8080" }], "80/udp": [{ HostPort: "8080" }] } },
  };
  await assert.rejects(f.start([{ Id: "web", Ports: [
    { PublicPort: 8080, Type: "tcp" }, { PublicPort: 8080, Type: "udp" },
  ] }]), /temporary failure/);
  await f.reconcile();
  assert.deepEqual(calls, [["tcp", "udp"], ["tcp", "udp"]]);
  await f.stop();
});

test("remove all batch listeners if a container stops during binding", async () => {
  const pending = Promise.withResolvers();
  const removed = [];
  const relay = {
    api(method, path, batch) {
      assert.deepEqual(batch.map(r => r.host_port), [8000, 9000]);
      return pending.promise;
    },
    unforward(id) { removed.push(id); },
  };
  const f = new AutoForward({ relay });
  const adding = f.add("app", published(8000, 9000)[0]);
  await f.remove("app");
  pending.resolve([{ id: 1 }, { id: 2 }]);
  await adding;
  assert.deepEqual(removed, [1, 2]);
  assert.equal(f.byContainer.size, 0);
});

test("retry only the failed batch when a container publishes more than 256 ports", async () => {
  const calls = [], removed = [];
  const relay = {
    api(method, path, batch) {
      calls.push(batch.length);
      if (calls.length === 2) throw new Error("temporary failure");
      return batch.map(({ port }) => ({ id: port }));
    },
    unforward(port) { removed.push(port); },
  };
  const ports = Array.from({ length: 257 }, (_, i) => 10000 + i);
  const f = new AutoForward({ relay });
  const [summary] = published(...ports);
  await f.add("app", summary);
  await f.add("app", summary);
  await f.add("app", summary);
  assert.deepEqual(calls, [256, 1, 1]);
  await f.stop();
  assert.deepEqual(removed, ports);
});

test("remember host ports in use until they can be bound", async () => {
  let taken = true;
  const relay = {
    api(method, path, batch) {
      if (taken && batch.some(rule => rule.host_port === 5432)) throw new Error("listen EADDRINUSE 127.0.0.1:5432");
      return batch.map(rule => ({ id: rule.port }));
    },
    unforward() {},
  };
  const f = new AutoForward({ relay });
  f.get = async path => path === "/containers/json" ? [{ Id: "pg" }]
    : { NetworkSettings: { Ports: { "5432/tcp": [{ HostPort: "5432" }], "80/tcp": [{ HostPort: "8080" }] } } };
  await f.reconcile();
  assert.deepEqual([...f.busy], [5432]);
  taken = false;
  await f.reconcile();
  assert.deepEqual([...f.busy], []);
  await f.stop();
});

test("ports of containers that run already are open when start() returns", async () => {
  const added = [];
  const f = new AutoForward({ relay: { api: async (method, path, batch) => batch.map(rule => ({ id: added.push(rule.host_port) })) } });
  f.watch = () => {};
  f.get = async path => path === "/containers/json" ? [{ Id: "web" }] : { NetworkSettings: { Ports: { "80/tcp": [{ HostPort: "8080" }] } } };
  await f.start();
  assert.deepEqual(added, [8080]);
  f.get = async () => { throw new Error("not ready"); };
  await f.start(); // the event stream tries again
});

test("ports of swarm services follow the service", async () => {
  const open = new Map();
  let ids = 0, services = [];
  const relay = { api: (method, path, batch) => batch.map(rule => { open.set(++ids, `${rule.host_port}/${rule.protocols[0]}`); return { id: ids }; }), unforward: id => open.delete(id) };
  const f = new AutoForward({ relay });
  f.watch = () => {};
  f.get = async path => path === "/services" ? services : [];
  const service = (...ports) => ({ ID: "s1", Spec: { Name: "web" }, Endpoint: { Ports: ports.map(([PublishedPort, Protocol, PublishMode]) => ({ PublishedPort, Protocol, PublishMode })) } });
  const ports = async (...list) => { services = list; await f.reconcile(); return [...open.values()].sort(); };
  await f.start();
  assert.deepEqual(await ports(service()), []); // Swarm has given it none yet
  assert.deepEqual(await ports(service([8080, "tcp", "ingress"], [53, "udp", "ingress"], [9000, "tcp", "host"])), ["53/udp", "8080/tcp"]);
  const before = ids;
  await f.reconcile();
  assert.equal(ids, before);
  assert.deepEqual(await ports(service([8081, "tcp", "ingress"])), ["8081/tcp"]);
  assert.deepEqual(await ports(), []);
  services = null; // not a manager
  await f.reconcile();
});
