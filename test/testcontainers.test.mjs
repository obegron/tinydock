import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { restore, runTests, save } from "tinydock";
import { hostCommand, runSuite } from "../lib/snapshot/tests.mjs";

test("the test runner passes literal arguments and preserves exit status", async () => {
  const script = 'process.exit(process.argv[1] === "a $ b" && process.env.FIXTURE === "ok" ? 7 : 9)';
  const code = await runSuite([process.execPath, "-e", script, "--", "a $ b"],
    undefined, { ...process.env, FIXTURE: "ok" }, new Promise(() => {}));
  assert.equal(code, 7);
  assert.equal(await runSuite([process.execPath, "-e", ""], undefined, process.env, new Promise(() => {})), 0);
});

test("VM shutdown terminates a pending suite and reports the original reason", async () => {
  const reason = new Error("guest stopped");
  await assert.rejects(runSuite([process.execPath, "-e", "setTimeout(() => {}, 60000)"],
    undefined, process.env, Promise.resolve(reason)), error => error === reason);
  await assert.rejects(runSuite(["/missing/tinydock-test"], undefined, process.env, new Promise(() => {})),
    { code: "ENOENT" });
});

test("test mode requires an explicit command separator and a usable Docker configuration", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-suite-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, ["bin/tinydock.mjs", "snapshot", "test", ...args],
    { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.match(cli("unused").stderr, /-- COMMAND/);
  assert.match(cli("unused", "--exec", "true", "--", "node").stderr, /-- COMMAND/);
  await assert.rejects(runTests("unused", []), /test command/);
  await assert.rejects(runTests("unused", ["node"], { autoForward: false }), /forwarding/);
  fs.writeFileSync(path.join(home, ".testcontainers.properties"), "tc.host=tcp://example.invalid:2375");
  const result = cli("unused", "--", "node", "--test", "--help");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tc.host/);
});

test("a host command during a save uses the VM's Docker and must succeed", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-suite-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const out = path.join(home, "env.json");
  const env = { HOME: home, OUT: out, DOCKER_CONTEXT: "other", TESTCONTAINERS_HOST_OVERRIDE: "example.invalid" };
  const context = { dockerHost: "tcp://127.0.0.1:1234", signal: new AbortController().signal };
  const script = 'require("node:fs").writeFileSync(process.env.OUT, JSON.stringify(process.env))';
  await hostCommand([process.execPath, "-e", script], { env })(context);
  const seen = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(seen.DOCKER_HOST, context.dockerHost);
  assert.equal(seen.TESTCONTAINERS_REUSE_ENABLE, "true");
  assert.equal(seen.TESTCONTAINERS_RYUK_DISABLED, "true");
  assert.match(seen.TESTCONTAINERS_DOCKER_CLIENT_STRATEGY, /EnvironmentAndSystemProperty/);
  assert.equal(seen.DOCKER_CONTEXT, undefined);
  assert.equal(seen.TESTCONTAINERS_HOST_OVERRIDE, undefined);
  await hostCommand([process.execPath, "-e", script], { env: { ...env, TESTCONTAINERS_RYUK_DISABLED: "false" } })(context);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).TESTCONTAINERS_RYUK_DISABLED, "false");
  await assert.rejects(hostCommand([process.execPath, "-e", "process.exit(3)"], { env })(context), /exit code 3/);
  const reason = new Error("cancelled");
  await assert.rejects(hostCommand([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { env })(
    { ...context, signal: AbortSignal.abort(reason) }), error => error === reason);
});

test("save commands and bind addresses are checked before starting a VM", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-suite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args], { encoding: "utf8" }).stderr;
  assert.match(cli("save", path.join(dir, "a"), "--", "true"), /--docker -- COMMAND/);
  assert.match(cli("save", path.join(dir, "a"), "--docker", "--"), /--docker -- COMMAND/);
  assert.match(cli("save", path.join(dir, "a"), "--bind", "127.0.0.2"), /--bind requires/);
  await assert.rejects(save(path.join(dir, "a"), { prepare() {} }), /docker: true/);
  await assert.rejects(restore(dir, { bind: "localhost" }), /IPv4/);
});
