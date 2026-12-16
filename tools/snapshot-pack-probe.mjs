// Run via rustfs-test.sh --packs BASE NEXT. Only use related, disposable guests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { s3 } from "../lib/snapshot/s3.mjs";
import { filesystem, transfer } from "../lib/snapshot/store.mjs";
import { download, pack, unpack, upload } from "../lib/snapshot/packs.mjs";

const [port, first, second] = process.argv.slice(2);
assert.match(port, /^\d{1,5}$/);
assert.ok(first && second && process.env.S3_TEST_ID && process.env.S3_TEST_SECRET);
const config = {
  TINYDOCK_S3_ENDPOINT: "http://127.0.0.1:" + port,
  TINYDOCK_S3_ACCESS_KEY_ID: process.env.S3_TEST_ID,
  TINYDOCK_S3_SECRET_ACCESS_KEY: process.env.S3_TEST_SECRET,
};
delete process.env.S3_TEST_ID;
delete process.env.S3_TEST_SECRET;
const remote = "s3://tinydock/" + randomUUID();
const objects = s3(remote + "/packs", config);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "td-packs-"));
const controller = new AbortController();
const { signal } = controller;
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());

async function timed(label, run) {
  const start = performance.now();
  const result = await run();
  console.log(JSON.stringify({ label, ms: Math.round(performance.now() - start), ...result }));
  return result;
}

try {
  const base = await timed("pack base", () => pack(first, tmp + "/base", null, signal));
  const next = await timed("pack next", () => pack(second, tmp + "/next",
    { dir: tmp + "/base", pin: base.revision }, signal));
  assert.notEqual(base.id, next.id);
  const native = await timed("native upload", () => transfer(filesystem(second), s3(remote + "/native", config), { signal }));
  const original = tmp + "/original";
  fs.mkdirSync(original);
  const plain = await timed("native download", () => transfer(s3(remote + "/native@" + native.revision, config),
    filesystem(original), { signal }));
  const bytes = fs.statSync(original + "/memory").size + fs.statSync(original + "/state").size;
  console.log(JSON.stringify({ nativeBytes: bytes }));
  await timed("packed upload", () => upload(tmp + "/next", next.revision, objects, signal));
  await timed("cold download", () => download(objects, next.revision, tmp + "/cold", null, signal));
  const warm = await timed("warm download", () => download(objects, next.revision, tmp + "/warm",
    { dir: tmp + "/base", pin: base.revision }, signal));
  assert.equal(warm.bytes, next.newBytes);
  const cold = await timed("reconstruct cold", () => unpack(tmp + "/cold", next.revision, tmp + "/cold-out", signal));
  assert.equal(cold.revision, plain.revision);
  // Remove both local sources and the cold copy to test independent lifetime.
  for (const name of ["base", "next", "cold"]) fs.rmSync(tmp + "/" + name, { recursive: true });
  const result = await timed("reconstruct warm", () => unpack(tmp + "/warm", next.revision, tmp + "/restored", signal));
  assert.equal(result.revision, plain.revision);
  for (const name of ["manifest.json", "state", "memory"]) {
    execFileSync("cmp", [original + "/" + name, tmp + "/restored/" + name]);
  }
  const query = process.argv[5] === "--postgres";
  const command = query ? 'docker exec pg psql -U postgres -Atc "SELECT * FROM snapshot_probe ORDER BY id"' : "echo ready";
  for (const name of ["original", "restored", "warm"]) {
    const pin = name === "warm" ? ["--pack-digest", next.revision] : [];
    await timed("boot " + name, () => {
      const output = execFileSync(process.execPath, ["tools/snapshot.mjs", "restore", tmp + "/" + name, ...pin, "--exec", command],
        { timeout: 90000, encoding: "utf8" }).trim();
      assert.equal(output, query ? "1|saved" : "ready");
    });
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
