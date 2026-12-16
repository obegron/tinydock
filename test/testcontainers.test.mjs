import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runTests } from "tinydock";
import { runSuite } from "../lib/snapshot/tests.mjs";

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
