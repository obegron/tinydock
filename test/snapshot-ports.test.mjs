import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { once } from "node:events";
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

test("reject missing VM ports and collisions with other published ports", async () => {
  const map = parsePorts(["5432:25432"]);
  await assert.rejects(checkPorts(map, published(5432)), /No running container/);
  await assert.rejects(checkPorts(map, published(5432, 25432)), /conflicts/);
});

test("reject an occupied localhost port before advertising the restore", async t => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const map = parsePorts([server.address().port + ":25432"]);
  await assert.rejects(checkPorts(map, published(25432)), { code: "EADDRINUSE" });
});

test("remap only the host listener and preserve the mapping across restarts", async () => {
  const added = [], removed = [];
  const relay = {
    api(method, path, rule) {
      added.push([rule.host_port, rule.port, rule.protocols[0]]);
      return { id: added.length };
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

test("failed TCP is retried without duplicating successful UDP on the same port", async () => {
  const calls = [];
  const relay = {
    api(method, path, rule) {
      calls.push(rule.protocols[0]);
      if (calls.length === 1) throw new Error("temporary failure");
      return { id: calls.length };
    },
    unforward() {},
  };
  const f = new AutoForward({ relay, portMap: parsePorts(["80:8080"]) });
  f.watch = () => {};
  f.get = async p => p === "/containers/json" ? [{ Id: "web" }] : {
    NetworkSettings: { Ports: { "80/tcp": [{ HostPort: "8080" }], "80/udp": [{ HostPort: "8080" }] } },
  };
  await assert.rejects(f.start(), /Incomplete/);
  await f.reconcile();
  assert.deepEqual(calls, ["tcp", "udp", "tcp"]);
  await f.stop();
});
