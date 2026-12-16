// Exercise the public package entry point without a registry or host Docker.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { save, restore, alias, aliases, unalias } from "tinydock";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-api-"));
process.env.HOME = process.env.USERPROFILE = home;
const dir = path.join(home, "ready");
const docker = process.argv.includes("--docker");
const listeners = process.listenerCount("SIGINT");
try {
  if (!docker) {
    await assert.rejects(save(dir, { exec: "exit 5" }), { exitCode: 5 });
    assert.ok(!fs.existsSync(dir));
  }
  const startup = new AbortController();
  const boot = save(dir, { docker, signal: startup.signal });
  startup.abort();
  await assert.rejects(boot, { name: "AbortError" });
  assert.ok(!fs.existsSync(dir));
  const saved = await save(dir, { docker, log() { throw new Error("broken sink"); }, exec: "echo hello >/tmp/marker; echo ready" });
  assert.equal(saved.output.trim(), "ready");
  assert.equal(saved.path, dir);
  const entry = await alias("demo", saved.path);
  assert.deepEqual(await aliases(), [entry]);
  for (const ref of ["@demo", saved.path]) {
    const controller = new AbortController();
    const vm = await restore(ref, { signal: controller.signal });
    try {
      assert.equal((await vm.exec("cat /tmp/marker && rm /tmp/marker")).trim(), "hello");
      await assert.rejects(vm.exec("echo whoops; exit 7"), { exitCode: 7, output: /whoops/ });
      assert.equal((await vm.exec("echo ok")).trim(), "ok");
      if (docker) {
        const res = await fetch(vm.dockerHost.replace("tcp:", "http:") + "/_ping");
        assert.equal(await res.text(), "OK");
      } else assert.equal(vm.dockerHost, undefined);
      if (ref === "@demo") {
        const pending = assert.rejects(vm.exec("sleep 30"), { name: "AbortError" });
        controller.abort();
        await pending;
        assert.equal(await vm.closed, controller.signal.reason);
      }
    } finally { await Promise.all([vm.close(), vm.close()]); }
    await assert.rejects(vm.exec("echo late"), /closed|abort/i);
  }
  assert.deepEqual(await unalias("demo"), entry);
  assert.ok(fs.existsSync(dir));
  assert.equal(process.listenerCount("SIGINT"), listeners);
  console.log("API restore, isolation, failed commands, abort and shutdown passed");
} finally { fs.rmSync(home, { recursive: true, force: true }); }
