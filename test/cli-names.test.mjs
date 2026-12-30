import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiPort } from "../lib/autoforward.mjs";

const cli = fileURLToPath(new URL("../bin/tinydock.mjs", import.meta.url));

test("only a command without --port gets another port when 2375 is taken", async () => {
  const busy = async () => "EADDRINUSE", free = async () => undefined, command = ["true"], bind = "127.0.0.1";
  assert.deepEqual(await apiPort({ bind, command, check: free }), { port: 2375, usual: 2375 });
  const { port, usual, note } = await apiPort({ bind, command, check: busy });
  assert.deepEqual([port, usual], [0, 2375], "tinydock start NAME asks for the usual one again");
  assert.match(note, /2375 is in use.*DOCKER_HOST/);
  assert.match((await apiPort({ bind, check: busy })).problem, /port 2375 is in use.*--port/);
  assert.match((await apiPort({ given: "2375", bind, command, check: busy })).problem, /port 2375 is in use/);
  assert.match((await apiPort({ bind, command, check: async () => "EACCES" })).problem, /cannot listen on 127.0.0.1:2375: EACCES/);
  assert.equal((await apiPort({ given: "0", bind, check: busy })).port, 0);
});

test("a port that is really taken", async t => {
  const server = net.createServer().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  assert.match((await apiPort({ given: String(server.address().port), bind: "127.0.0.1", command: ["true"] })).problem, /is in use/);
});

test("commands about a whole VM take its name alone", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-names-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: home, XDG_RUNTIME_DIR: home, LOCALAPPDATA: home, TINYDOCK_CACHE: home, DOCKER_HOST: "" } });
  for (const command of ["env", "inspect", "pause", "resume"]) {
    const { status, stderr } = run(command, "shop");
    assert.equal(status, 1, stderr);
    assert.match(stderr, /no VM/);
    for (const wrong of [["shop", "bank"], ["shop", "--vm", "bank"]]) {
      const { status, stderr } = run(command, ...wrong);
      assert.equal(status, 2);
      assert.match(stderr, /name one VM/);
    }
  }
  for (const command of ["env", "slow"]) assert.match(run(command, "--help").stdout, /--vm NAME/);
});
