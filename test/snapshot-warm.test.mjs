import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AutoForward } from "../lib/autoforward.mjs";
import { checkWarmManifest } from "../lib/snapshot/format.mjs";
import { captureWarm, parseWarmOption, warmTargets } from "../lib/snapshot/warm.mjs";

const PG = "a".repeat(64), OTHER = "b".repeat(64);
const learn = () => {};

test("validate warm save options", () => {
  assert.deepEqual(parseWarmOption(undefined, false), []);
  assert.deepEqual(parseWarmOption({ port: 25432, learn }, true), [{ port: 25432, connections: 4, learn }]);
  assert.equal(parseWarmOption([{ port: 1, connections: 64, learn }], true)[0].connections, 64);
  assert.throws(() => parseWarmOption({ port: 25432, learn }, false), /requires docker/);
  for (const bad of [{ port: 0, learn }, { port: 65536, learn }, { port: 1.5, learn }, { port: 1 },
    { port: 1, learn, connections: 0 }, { port: 1, learn, connections: 65 }, null]) {
    assert.throws(() => parseWarmOption(bad, true));
  }
  assert.throws(() => parseWarmOption([{ port: 1, learn }, { port: 1, learn }], true), /Duplicate/);
  assert.throws(() => parseWarmOption([], true), /1 to 8/);
});

test("validate warm manifest entries", () => {
  checkWarmManifest(undefined);
  checkWarmManifest([{ port: 25432, target: 40001, container: PG }]);
  for (const bad of [{}, [{ port: 25432, target: 0, container: PG }], [{ port: 25432, target: 1, container: "pg" }],
    [null], Array(9).fill({ port: 1, target: 2, container: PG })]) {
    assert.throws(() => checkWarmManifest(bad), /Invalid warm/);
  }
});

test("forward a warm container's published TCP port to tdwarm only", async () => {
  const added = [];
  const relay = {
    api(method, path, batch) {
      return batch.map(rule => ({ id: added.push([rule.host_port, rule.port, rule.protocols[0]]) }));
    },
    unforward() {},
  };
  const f = new AutoForward({ relay, portMap: new Map([[25432, 5432]]),
    targets: warmTargets([{ port: 25432, target: 40001, container: PG }]) });
  f.watch = () => {};
  const ports = PublicPort => [{ PublicPort, Type: "tcp" }, { PublicPort, Type: "udp" }];
  await f.start([{ Id: PG, Ports: ports(25432) }, { Id: OTHER, Ports: ports(8080) }]);
  assert.deepEqual(added, [[5432, 40001, "tcp"], [5432, 25432, "udp"], [8080, 8080, "tcp"], [8080, 8080, "udp"]]);
  // Bookkeeping stays on the published port, so a reconcile adds nothing.
  await f.add(PG);
  assert.equal(added.length, 4);
  await f.stop();
});

test("a replacement container on the same port is not sent to tdwarm", async () => {
  const added = [];
  const relay = { api: (m, p, batch) => batch.map(rule => ({ id: added.push(rule.port) })), unforward() {} };
  const f = new AutoForward({ relay, targets: warmTargets([{ port: 25432, target: 40001, container: PG }]) });
  await f.add(OTHER, { Ports: [{ PublicPort: 25432, Type: "tcp" }] });
  await f.add(PG, { Ports: [{ PublicPort: 25432, Type: "tcp" }] });
  assert.deepEqual(added, [25432, 40001]);
});

test("capture starts tdwarm in the container's namespace, learns, then warms", async () => {
  const scripts = [], forwards = [], removed = [], learned = [];
  const docker = async (method, url) => url === "/containers/json"
    ? { json: [{ Id: OTHER, Ports: [] }, { Id: PG, Ports: [{ PublicPort: 25432, PrivatePort: 5432, Type: "tcp" }] }] }
    : { json: { State: { Pid: 4242 } } };
  const manifest = await captureWarm([{ port: 25432, connections: 3, learn: async to => learned.push(to) }], {
    docker,
    run: async script => {
      scripts.push(script);
      return script.includes("tdwarm serve") ? "40001\n" : "done ok\n";
    },
    forward: async vmPort => ({ id: forwards.push(vmPort), port: 50000 }),
    unforward: id => removed.push(id),
    wait: promise => promise,
  });
  assert.deepEqual(manifest, [{ port: 25432, target: 40001, container: PG }]);
  assert.match(scripts[0], /--netns \/proc\/4242\/ns\/net --upstream 127\.0\.0\.1:5432/);
  assert.match(scripts[0], /--learn/);
  assert.deepEqual(forwards, [40001]);
  assert.deepEqual(learned, [{ host: "127.0.0.1", port: 50000 }]);
  assert.deepEqual(removed, [1]);
  assert.match(scripts[1], /'warm 3'.*'learn off'/);
});

test("capture fails when no container publishes the warm port", async () => {
  await assert.rejects(captureWarm([{ port: 25432, connections: 1, learn }], {
    docker: async () => ({ json: [] }), run: async () => "", forward: async () => ({}), unforward() {}, wait: p => p,
  }), /No running container publishes VM port 25432/);
});

const gcc = spawnSync("gcc", ["--version"]).status === 0;

test("tdwarm builds and passes its SCRAM primitive self-test", { skip: !gcc && "gcc not found" }, () => {
  const source = fileURLToPath(new URL("../rootfs/tdwarm.c", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdwarm-"));
  try {
    const bin = path.join(dir, "tdwarm");
    execFileSync("gcc", ["-O2", "-Wall", "-Wextra", "-Werror", "-pthread", "-o", bin, source]);
    assert.equal(execFileSync(bin, ["selftest"], { encoding: "utf8" }).trim(), "selftest ok");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
