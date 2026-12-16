// Run only against an explicitly supplied disposable localhost registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const port = process.argv[2];
assert.match(port || "", /^\d{1,5}$/);
const repo = `oci://127.0.0.1:${port}/tinydock/${randomUUID()}`;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-oci-test-"));
const native = path.join(home, "native");
const layout = "oci-layout://" + path.join(home, "layout");

function cli(...args) {
  return execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

try {
  const marker = randomUUID();
  cli("save", native, "--exec", `echo ${marker} >/tmp/saved`);
  const copied = JSON.parse(cli("copy", native, layout));
  const pushed = JSON.parse(cli("push", layout, repo + ":test"));
  assert.equal(pushed.id, copied.id);
  assert.equal(pushed.revision, copied.revision);
  assert.equal(JSON.parse(cli("inspect", repo + ":test")).revision, pushed.revision);
  const pinned = repo + "@" + pushed.revision;
  const verified = JSON.parse(cli("verify", pinned));
  assert.equal(verified.revision, pushed.revision);
  const pulled = JSON.parse(cli("pull", pinned));
  assert.equal(pulled.id, copied.id);
  assert.deepEqual(JSON.parse(cli("verify", pushed.revision)), verified);
  assert.equal(JSON.parse(cli("pull", pinned)).cached, true);
  assert.equal(cli("restore", pushed.revision, "--exec", "cat /tmp/saved"), marker);
  fs.appendFileSync(path.join(pulled.path, "memory"), "!");
  assert.throws(() => cli("verify", pushed.revision), /Oversized memory/);
  assert.throws(() => cli("pull", pinned), /Oversized memory/);
  console.log("Snapshot registry round trip and cache corruption checks passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
