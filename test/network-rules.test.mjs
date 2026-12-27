import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { networkRules } from "../lib/relay.mjs";
import { save } from "../lib/snapshot/api.mjs";

test("--network gives the relay its rules", () => {
  assert.deepEqual(networkRules(undefined), {});
  assert.deepEqual(networkRules("none"), { EGRESS: "" });
  assert.deepEqual(networkRules("silent"), { EGRESS: "", TINYDOCK_SILENT: "1" });
  assert.deepEqual(networkRules("public, silent"), { EGRESS: "public", TINYDOCK_SILENT: "1" });
  assert.throws(() => networkRules("sink,silent"), /cannot be combined/);
  assert.deepEqual(networkRules("public, *.example.com:443"), { EGRESS: "public, *.example.com:443" });
  for (const text of ["", " ", ",", "none,lan", "lan,", "lan,,public", "http://a.com", "a.com:0"]) {
    assert.throws(() => networkRules(text), /must be/, text);
  }
});

test("a wrong --network is refused before anything starts", async () => {
  const cli = fileURLToPath(new URL("../bin/tinydock.mjs", import.meta.url));
  for (const args of [[], ["cluster"]]) {
    const { status, stderr } = spawnSync(process.execPath, [cli, ...args, "--network", "none,lan"], { encoding: "utf8" });
    assert.equal(status, 2, stderr);
    assert.match(stderr, /--network: must be none/);
  }
  await assert.rejects(async () => save("/nonexistent/x", { docker: true, network: "lan,,public" }), /network: must be/);
  await assert.rejects(async () => save("/nonexistent/x", { docker: false, network: "none" }), /requires a Docker snapshot/);
});
