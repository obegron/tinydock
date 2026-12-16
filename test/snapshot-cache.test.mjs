import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { encode } from "../lib/snapshot/codec.mjs";
import { digest, emulator, sha } from "../lib/snapshot/format.mjs";
import { envelope } from "../lib/snapshot/oci.mjs";

test("cached operations use the exact bytes verified against their S3 or OCI pin", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const { cache, ensureCache, cachePath } = await import("../lib/snapshot/cache.mjs");
  const { storageCommand } = await import("../lib/snapshot/transfer.mjs");
  const { alias, unalias, restore } = await import("tinydock");
  assert.ok(cache.startsWith(home + path.sep));

  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const unrelated = path.join(home, "unrelated");
  fs.mkdirSync(unrelated);
  fs.symlinkSync(unrelated, cache);
  assert.throws(ensureCache, /unsafe/);
  assert.deepEqual(fs.readdirSync(unrelated), []);
  fs.unlinkSync(cache);
  ensureCache();

  const state = { size: 65536, stack: 42, next: 2, nextFile: 2, files: {},
    timers: [[7, 101, 2]], monotonic: 100, poll: { handle: 1, arg: 5, callback: 12 } };
  const manifest = encode(home, { node: process.version, arch: process.arch, platform: process.platform,
    emulator: digest(JSON.stringify(emulator)), image: "b".repeat(64), docker: false, ip: "" },
    state, (_, length) => Buffer.alloc(length));
  const index = Buffer.from(JSON.stringify(manifest));
  const originalRead = fs.readFileSync;
  for (const source of [index, envelope(index)]) {
    const pin = sha(source);
    const dir = cachePath(pin);
    fs.mkdirSync(dir);
    if (source !== index) fs.writeFileSync(path.join(dir, "source.json"), source);
    for (const blob of manifest.blobs) fs.copyFileSync(path.join(home, blob.role), path.join(dir, blob.role));
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(file, index);
    const name = source === index ? "native" : "oci";
    const entry = await alias(name, pin);
    assert.deepEqual(entry, { kind: "cache", name, dir, revision: pin });
    await assert.rejects(alias("ambiguous", pin, { packDigest: pin }), /pack digest/);
    const verified = await storageCommand(["verify", "@" + name], "", new AbortController().signal);
    assert.equal(verified.revision, pin);
    let reads = 0;
    const intercept = t.mock.method(fs, "readFileSync", (target, ...args) => {
      const data = originalRead(target, ...args);
      if (target === file && ++reads === 1) {
        fs.writeFileSync(file, JSON.stringify({ ...manifest, title: "replacement" }));
      }
      return data;
    });
    const output = dir + "-copy";
    const result = await storageCommand(["copy", pin, output], "", new AbortController().signal);
    intercept.mock.restore();
    assert.equal(reads, 1);
    assert.equal(result.source, pin);
    assert.deepEqual(fs.readFileSync(path.join(output, "manifest.json")), index);
    await assert.rejects(storageCommand(["verify", pin], "", new AbortController().signal), /mismatch/);
    await assert.rejects(restore("@" + name), /mismatch/);
    fs.rmSync(dir, { recursive: true });
    await assert.rejects(restore("@" + name), /Missing or unsafe/);
    assert.deepEqual(await unalias(name), entry);
  }
});
