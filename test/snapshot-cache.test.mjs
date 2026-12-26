import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { encode } from "../lib/snapshot/codec.mjs";
import { digest, sha } from "../lib/snapshot/format.mjs";
import { envelope } from "../lib/snapshot/oci.mjs";

test("cached operations use the exact bytes verified against their S3 or OCI pin", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const { cache, ensureCache, cachePath } = await import("../lib/snapshot/cache.mjs");
  const { storageCommand } = await import("../lib/snapshot/transfer.mjs");
  const { alias, unalias, restore } = await import("tinydock/snapshot");
  assert.ok(cache.startsWith(home + path.sep));

  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const unrelated = path.join(home, "unrelated");
  fs.mkdirSync(unrelated);
  fs.symlinkSync(unrelated, cache);
  assert.throws(ensureCache, /unsafe/);
  assert.deepEqual(fs.readdirSync(unrelated), []);
  fs.unlinkSync(cache);
  ensureCache();

  const state = { engine: "bochs", size: 65536, stack: 42, next: 2, monotonic: 100, fds: [],
    poll: { handle: 1, arg: 5, callback: 12 } };
  const emulatorFiles = [["bochs.wasm", "c".repeat(64)]];
  const manifest = encode(home, { node: process.version, arch: process.arch, platform: process.platform,
    emulatorFiles, emulator: digest(JSON.stringify(emulatorFiles)), image: "b".repeat(64), docker: false, ip: "" },
    state, (_, length) => Buffer.alloc(length));
  const index = Buffer.from(JSON.stringify(manifest));
  const originalOpen = fs.openSync, originalClose = fs.closeSync;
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
    const memory = path.join(dir, "memory");
    const bytes = fs.readFileSync(memory);
    fs.writeFileSync(memory, Buffer.alloc(bytes.length, 13));
    const network = t.mock.method(globalThis, "fetch", () => assert.fail("Unverified upload"));
    await assert.rejects(storageCommand(["push", "@" + name, "oci://example.org/demo:test"]), /Corrupt memory/);
    assert.equal(network.mock.callCount(), 0);
    network.mock.restore();
    fs.writeFileSync(memory, bytes);
    let reads = 0, manifestFd;
    const opened = t.mock.method(fs, "openSync", (target, ...args) => {
      const fd = originalOpen(target, ...args);
      if (target === file) manifestFd = fd;
      return fd;
    });
    const intercept = t.mock.method(fs, "closeSync", fd => {
      originalClose(fd);
      if (fd === manifestFd) {
        manifestFd = undefined;
        if (++reads === 1) fs.writeFileSync(file, JSON.stringify({ ...manifest, title: "replacement" }));
      }
    });
    const output = dir + "-copy";
    const result = await storageCommand(["copy", pin, output], "", new AbortController().signal);
    intercept.mock.restore();
    opened.mock.restore();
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
