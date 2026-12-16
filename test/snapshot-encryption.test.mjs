import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKey, encrypt, decrypt } from "tinydock";
import { abi, identity, sha } from "../lib/snapshot/format.mjs";

const block = 1 << 20;
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-crypt-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keyFile = root + "/key";
  await generateKey(keyFile);
  const source = root + "/native";
  fs.mkdirSync(source);
  // Opaque payloads exercise exact boundaries, repeated records and a short tail.
  const blobs = ["state", "memory"].map((role, i) => {
    const data = Buffer.alloc(i ? 2 * block + 7 : block, 42);
    fs.writeFileSync(source + "/" + role, data);
    return { role, size: data.length, digest: sha(data) };
  });
  const m = { format: 3, abi, codec: "v8-zstd-v1", node: process.version, arch: process.arch,
    platform: process.platform, title: "sensitive title", docker: false, ip: "", heap: 4 * block,
    emulator: "a".repeat(64), image: "b".repeat(64), stateHash: sha("s"), memoryHash: sha("m"), blobs };
  m.id = identity(m);
  const index = Buffer.from(JSON.stringify(m, null, 2));
  fs.writeFileSync(source + "/manifest.json", index);
  const sealed = root + "/sealed";
  const { revision } = await encrypt(source, sealed, { keyFile });
  return { root, source, m, index, keyFile, sealed, revision, dest: root + "/out" };
}

test("encrypted exports hide metadata, randomize every file and preserve exact native bytes", async t => {
  const { source, m, index, keyFile, sealed, revision, dest } = await fixture(t);
  const second = sealed + "-2";
  await encrypt(source, second, { keyFile });
  assert.equal(sha(fs.readFileSync(sealed + "/manifest.enc")), revision);
  assert.deepEqual(fs.readdirSync(sealed).sort(), ["manifest.enc", "memory.enc", "state.enc"]);
  for (const name of fs.readdirSync(sealed)) {
    const bytes = fs.readFileSync(sealed + "/" + name);
    assert.ok(!bytes.equals(fs.readFileSync(second + "/" + name)));
    for (const secret of [m.title, m.id, m.memoryHash, Buffer.alloc(64, 42)]) assert.ok(!bytes.includes(secret));
  }
  await assert.rejects(decrypt(second, dest, { keyFile, digest: revision }), /revision mismatch/);
  const result = await decrypt(sealed, dest, { keyFile, digest: revision });
  assert.equal(result.revision, sha(index));
  for (const name of fs.readdirSync(source)) {
    assert.ok(fs.readFileSync(dest + "/" + name).equals(fs.readFileSync(source + "/" + name)));
  }
  if (process.platform !== "win32") {
    for (const file of [keyFile, sealed, dest, ...[sealed, dest].flatMap(d => fs.readdirSync(d).map(n => d + "/" + n))]) {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
  }
});

test("reject wrong keys, symlinks, existing targets and corrupt plaintext without publication", async t => {
  const { root, source, keyFile, sealed, dest } = await fixture(t);
  await assert.rejects(generateKey(keyFile), { code: "EEXIST" });
  await generateKey(root + "/other");
  await assert.rejects(decrypt(sealed, dest, { keyFile: root + "/other" }), /authentication/);
  for (const size of [0, 31, 33]) {
    fs.writeFileSync(root + "/other", Buffer.alloc(size));
    await assert.rejects(decrypt(sealed, dest, { keyFile: root + "/other" }), /32-byte/);
  }
  fs.symlinkSync(keyFile, root + "/link");
  await assert.rejects(encrypt(source, dest, { keyFile: root + "/link" }), /regular file/);
  await assert.rejects(decrypt(sealed, source, { keyFile }), /exists/);
  fs.symlinkSync(root + "/missing", root + "/dangling");
  await assert.rejects(decrypt(sealed, root + "/dangling", { keyFile }), /exists/);
  fs.renameSync(sealed + "/state.enc", root + "/state.enc");
  fs.symlinkSync(root + "/state.enc", sealed + "/state.enc");
  await assert.rejects(decrypt(sealed, dest, { keyFile }), /regular file/);
  fs.appendFileSync(source + "/memory", "!");
  await assert.rejects(encrypt(source, dest, { keyFile }), /Oversized/);
  assert.ok(!fs.readdirSync(root).some(n => n.startsWith("out")));
});

test("reject metadata and payload edits, record reordering, truncation and cross-export swaps", async t => {
  const { root, source, keyFile, sealed, dest } = await fixture(t);
  const other = root + "/other";
  await encrypt(source, other, { keyFile });
  const stride = block + 16;
  for (const name of ["manifest.enc", "memory.enc", "state.enc"]) {
    const file = sealed + "/" + name;
    const original = fs.readFileSync(file);
    const variants = [original.subarray(0, -1), Buffer.concat([original, Buffer.of(0)]),
      fs.readFileSync(other + "/" + name)];
    for (const offset of [0, 8, 41, original.length - 1]) {
      const bad = Buffer.from(original);
      bad[offset] ^= 1;
      variants.push(bad);
    }
    if (name === "memory.enc") {
      const a = original.subarray(0, stride), b = original.subarray(stride, 2 * stride);
      const tail = original.subarray(2 * stride);
      variants.push(a, Buffer.concat([b, a, tail]), Buffer.concat([a, a, tail]),
        Buffer.concat([fs.readFileSync(sealed + "/state.enc"), b, tail]));
    }
    for (const bad of variants) {
      fs.writeFileSync(file, bad);
      await assert.rejects(decrypt(sealed, dest, { keyFile }), /authentication|Unsupported|size/);
      assert.ok(!fs.readdirSync(root).some(n => n.startsWith("out")));
    }
    fs.writeFileSync(file, original);
  }
});

test("cancellation cleans up both directions", async t => {
  const { root, source, keyFile, sealed, dest } = await fixture(t);
  for (const [operation, input] of [[encrypt, source], [decrypt, sealed]]) {
    const controller = new AbortController();
    const pending = operation(input, dest, { keyFile, signal: controller.signal });
    setImmediate(() => controller.abort());
    await assert.rejects(pending, /abort/i);
    assert.ok(!fs.readdirSync(root).some(n => n.startsWith("out")));
  }
});

test("CLI requires explicit key files and never silently falls back to plaintext", async t => {
  const { root, source, dest, m } = await fixture(t);
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe", env: { ...process.env, TD_DIST: "/missing" } });
  const key = root + "/cli-key";
  assert.equal(cli("keygen", key), "");
  assert.throws(() => cli("encrypt", source, dest), /--key-file/);
  assert.throws(() => cli("copy", source, dest, "--key-file", key), /--key-file/);
  const output = cli("encrypt", source, dest, "--key-file", key);
  assert.ok(!output.includes(m.id));
  const { revision } = JSON.parse(output);
  cli("decrypt", dest, root + "/decoded", "--key-file", key, "--digest", revision);
  assert.equal(JSON.parse(cli("verify", root + "/decoded")).id, m.id);
});
