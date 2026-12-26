import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKey, encrypt, decrypt } from "tinydock/snapshot";
import { bochsAbi as abi, digest, identity, sha } from "../lib/snapshot/format.mjs";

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
    emulatorFiles: [["bochs.wasm", "c".repeat(64)]], emulator: digest(JSON.stringify([["bochs.wasm", "c".repeat(64)]])), image: "b".repeat(64), stateHash: sha("s"), memoryHash: sha("m"), blobs };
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
    { encoding: "utf8", stdio: "pipe", env: { ...process.env, TINYDOCK_DIST: "/missing" } });
  const key = root + "/cli-key";
  assert.equal(cli("keygen", key), "");
  assert.throws(() => cli("encrypt", source, dest), /--key-file/);
  assert.throws(() => cli("copy", source, dest, "--key-file", key), /--key-file/);
  const output = cli("encrypt", source, dest, "--key-file", key);
  assert.ok(!output.includes(m.id));
  const { revision } = JSON.parse(output);
  cli("decrypt", dest, root + "/decoded", "--key-file", key, "--digest", revision);
  assert.equal(JSON.parse(cli("verify", root + "/decoded")).id, m.id);
  const next = root + "/next-key";
  const rotated = root + "/rotated";
  cli("keygen", next);
  assert.throws(() => cli("rekey", dest, rotated, "--key-file", key), /--new-key-file/);
  assert.throws(() => cli("decrypt", dest, rotated, "--key-file", key, "--new-key-file", next), /--new-key-file/);
  const result = JSON.parse(cli("rekey", dest, rotated, "--key-file", key,
    "--new-key-file", next, "--digest", revision));
  assert.notEqual(result.revision, revision);
  cli("decrypt", rotated, root + "/opened", "--key-file", next, "--digest", result.revision);
  assert.equal(JSON.parse(cli("verify", root + "/opened")).id, m.id);
});

test("encrypted S3 transfer sends only sealed files and preserves native storage", async t => {
  const { pushEncrypted, pullEncrypted } = await import("tinydock/snapshot");
  const { root, source, m, keyFile, dest } = await fixture(t);
  const target = "s3://tinydock/demo";
  const objects = new Map();
  const original = process.env;
  process.env = { ...original, TINYDOCK_S3_ENDPOINT: "http://127.0.0.1:9000",
    TINYDOCK_S3_ACCESS_KEY_ID: "test", TINYDOCK_S3_SECRET_ACCESS_KEY: "test" };
  t.after(() => { process.env = original; });
  t.mock.method(os, "tmpdir", () => root);
  let cancel, fail = false;
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const key = url.pathname;
    assert.equal(url.origin, "http://127.0.0.1:9000");
    assert.match(key, /^\/tinydock\/demo\/(blobs\/[a-f0-9]{64}|indexes\/[a-f0-9]{64}\.json)$/);
    if (opts.method === "PUT") {
      const body = Buffer.from(await new Response(opts.body).arrayBuffer());
      assert.equal(sha(body), "sha256:" + opts.headers["x-amz-content-sha256"]);
      for (const secret of [m.id, m.title, m.stateHash, Buffer.alloc(64, 42), fs.readFileSync(keyFile)]) {
        assert.ok(!body.includes(secret));
      }
      if (fail && body.length > 1024 * 1024) return new Response(null, { status: 500 });
      objects.set(key, body);
      return new Response(null);
    }
    assert.equal(opts.method, "GET");
    downloads.push(key);
    if (key.includes("/blobs/")) cancel?.abort();
    return new Response(objects.get(key));
  });
  const clean = () => {
    assert.ok(!fs.readdirSync(root).some(n => n.startsWith("td-sealed-") || n.startsWith("out")));
  };
  await assert.rejects(pullEncrypted(target, dest, { keyFile }), /trusted/);
  await assert.rejects(pushEncrypted(source, target + "@" + sha("x"), { keyFile }), /pinned/);
  fail = true;
  await assert.rejects(pushEncrypted(source, target, { keyFile }), /500/);
  assert.ok(![...objects.keys()].some(k => k.includes("/indexes/")));
  clean();
  fail = false;
  objects.clear();
  const { revision } = await pushEncrypted(source, target, { keyFile });
  const ref = target + "@" + revision;
  const keys = [...objects.keys()];
  assert.equal(keys.length, 4);
  assert.equal(keys[3], "/tinydock/demo/indexes/" + revision.slice(7) + ".json");
  cancel = new AbortController();
  await assert.rejects(pullEncrypted(ref, dest, { keyFile, signal: cancel.signal }), /abort/i);
  cancel = undefined;
  clean();
  for (const key of keys) {
    const body = objects.get(key);
    body[10] ^= 1;
    await assert.rejects(pullEncrypted(ref, dest, { keyFile }), /mismatch|Corrupt|authentication/);
    body[10] ^= 1;
    clean();
  }
  await generateKey(root + "/wrong");
  downloads.length = 0;
  await assert.rejects(pullEncrypted(ref, dest, { keyFile: root + "/wrong" }), /authentication/);
  assert.deepEqual(downloads, [keys[3], keys[0]]);
  const invalid = JSON.parse(objects.get(keys[3]));
  invalid.blobs[2].size++;
  const bad = Buffer.from(JSON.stringify(invalid));
  objects.set("/tinydock/demo/indexes/" + sha(bad).slice(7) + ".json", bad);
  downloads.length = 0;
  await assert.rejects(pullEncrypted(target + "@" + sha(bad), dest, { keyFile }), /size mismatch/);
  assert.equal(downloads.length, 2);
  clean();
  const result = await pullEncrypted(ref, dest, { keyFile });
  assert.equal(result.source, revision);
  for (const name of fs.readdirSync(source)) {
    assert.ok(fs.readFileSync(dest + "/" + name).equals(fs.readFileSync(source + "/" + name)));
  }
});

test("streaming recovery handles split tags, late failures and cancellation without a ciphertext spool", async t => {
  const { pullEncrypted } = await import("tinydock/snapshot");
  const { root, sealed, source, keyFile, dest } = await fixture(t);
  const original = process.env;
  process.env = { ...original, TINYDOCK_S3_ENDPOINT: "http://127.0.0.1:9000",
    TINYDOCK_S3_ACCESS_KEY_ID: "test", TINYDOCK_S3_SECRET_ACCESS_KEY: "test" };
  t.after(() => { process.env = original; });
  t.mock.method(os, "tmpdir", () => { throw new Error("Unexpected temporary storage"); });
  const objects = new Map();
  const blobs = ["manifest", "state", "memory"].map(role => {
    const bytes = fs.readFileSync(sealed + "/" + role + ".enc");
    const digest = sha(bytes);
    objects.set(digest.slice(7), bytes);
    return { role, digest, size: bytes.length };
  });
  const memory = objects.get(blobs[2].digest.slice(7));
  const controller = new AbortController();
  let index, mode;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname.includes("/indexes/")) return new Response(index);
    const bytes = objects.get(url.pathname.split("/").at(-1));
    if (bytes !== memory) return new Response(bytes);
    return new Response((async function* () {
      yield bytes.subarray(0, block + 5);
      yield bytes.subarray(block + 5, block + 16);
      if (mode === "cancel") controller.abort();
      if (mode === "truncate") return;
      yield bytes.subarray(block + 16);
      if (mode === "extra") yield Buffer.of(0);
    })());
  });
  const pull = (action, signal) => {
    mode = action;
    index = Buffer.from(JSON.stringify({ format: "TDSEAL01", blobs }));
    return pullEncrypted("s3://tinydock/demo@" + sha(index), dest, { keyFile, signal });
  };
  const clean = () => assert.ok(!fs.readdirSync(root).some(n => n.startsWith("out")));
  await assert.rejects(pull("cancel", controller.signal), /abort/i);
  clean();
  await assert.rejects(pull("truncate"), /Corrupt memory/);
  clean();
  await assert.rejects(pull("extra"), /Oversized memory/);
  clean();
  memory[memory.length - 1] ^= 1;
  await assert.rejects(pull("tamper"), /authentication/);
  memory[memory.length - 1] ^= 1;
  clean();
  // Valid tags and native bytes still require a matching transport digest.
  blobs[2].digest = sha("wrong digest");
  objects.set(blobs[2].digest.slice(7), memory);
  await assert.rejects(pull("digest"), /Corrupt memory/);
  clean();
  blobs[2].digest = sha(memory);
  await pull("success");
  assert.ok(fs.readFileSync(dest + "/memory").equals(fs.readFileSync(source + "/memory")));
});

test("encrypted transport refuses unknown formats, unsafe roles and oversized descriptors", async () => {
  const { parseSealedIndex } = await import("../lib/snapshot/encrypted-transfer.mjs");
  const blobs = ["manifest", "state", "memory"].map(role => ({ role, digest: sha(role), size: 128 }));
  const parse = () => parseSealedIndex(Buffer.from(JSON.stringify({ format: "TDSEAL01", blobs })));
  assert.deepEqual(parse(), { blobs });
  assert.throws(() => parseSealedIndex(Buffer.from('{"format":3}')), /encrypted snapshot/);
  blobs[2].role = "../memory";
  assert.throws(parse, /descriptor/);
  blobs[2].role = "memory";
  const { sealedLimits } = await import("../lib/snapshot/encryption.mjs");
  blobs[2].size = sealedLimits.memory + 1;
  assert.throws(parse, /descriptor/);
});

test("encrypted OCI publication omits guest annotations and authenticates layer descriptors", async t => {
  const { pushEncrypted, pullEncrypted } = await import("tinydock/snapshot");
  const { root, source, m, keyFile, dest } = await fixture(t);
  const repo = "oci://localhost:5000/demo";
  const objects = new Map();
  let manifest;
  t.mock.method(os, "tmpdir", () => root);
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const name = url.pathname.split("/").at(-1);
    if (opts.method === "HEAD") return new Response(null, { status: 404 });
    if (opts.method === "POST") return new Response(null, { status: 202,
      headers: { location: "/v2/demo/blobs/uploads/session" } });
    if (opts.method === "PUT") {
      const body = Buffer.from(await new Response(opts.body).arrayBuffer());
      const pin = sha(body);
      for (const secret of [m.id, m.title, m.stateHash, Buffer.alloc(64, 42), fs.readFileSync(keyFile)]) {
        assert.ok(!body.includes(secret));
      }
      if (name === "session") assert.equal(url.searchParams.get("digest"), pin);
      else manifest = JSON.parse(body);
      objects.set(pin, body);
      return new Response(null, { status: 201, headers: { "docker-content-digest": pin } });
    }
    assert.equal(opts.method, "GET");
    return new Response(objects.get(name));
  });
  const { revision } = await pushEncrypted(source, repo + ":sealed", { keyFile });
  assert.equal(manifest.annotations, undefined);
  assert.match(manifest.artifactType, /encrypted/);
  assert.equal(manifest.layers.length, 3);
  assert.equal(objects.size, 5);
  manifest.layers.reverse();
  const bad = Buffer.from(JSON.stringify(manifest));
  objects.set(sha(bad), bad);
  await assert.rejects(pullEncrypted(repo + "@" + sha(bad), dest, { keyFile }), /layer mismatch/);
  assert.ok(!fs.existsSync(dest));
  await pullEncrypted(repo + "@" + revision, dest, { keyFile });
  assert.ok(fs.readFileSync(dest + "/memory").equals(fs.readFileSync(source + "/memory")));
});

test("rotation creates a new sealed export and leaves the original intact", async t => {
  const { rekey } = await import("tinydock/snapshot");
  const { root, source, keyFile, sealed, revision, dest } = await fixture(t);
  const newKeyFile = root + "/next";
  fs.copyFileSync(keyFile, newKeyFile);
  await assert.rejects(rekey(sealed, dest, { keyFile, newKeyFile }), /different key/);
  fs.unlinkSync(newKeyFile);
  await generateKey(newKeyFile);
  const options = { keyFile, newKeyFile, digest: revision };
  await assert.rejects(rekey(sealed, dest, { ...options, digest: sha("other") }), /revision mismatch/);
  const controller = new AbortController();
  const pending = rekey(sealed, dest, { ...options, signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, /abort/i);
  assert.ok(!fs.readdirSync(root).some(n => n.startsWith("out")));
  const rotated = await rekey(sealed, dest, options);
  assert.notEqual(rotated.revision, revision);
  assert.deepEqual(fs.readdirSync(dest).sort(), ["manifest.enc", "memory.enc", "state.enc"]);
  await assert.rejects(decrypt(dest, root + "/opened", { keyFile }), /authentication/);
  await decrypt(dest, root + "/opened", { keyFile: newKeyFile, digest: rotated.revision });
  await decrypt(sealed, root + "/original", { keyFile, digest: revision });
  for (const name of fs.readdirSync(source)) {
    const expected = fs.readFileSync(source + "/" + name);
    for (const dir of ["opened", "original"]) {
      assert.ok(fs.readFileSync(root + "/" + dir + "/" + name).equals(expected));
    }
  }
  const memory = sealed + "/memory.enc";
  const bytes = fs.readFileSync(memory);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(memory, bytes);
  await assert.rejects(rekey(sealed, root + "/broken", options), /authentication/);
  assert.ok(!fs.readdirSync(root).some(n => n.startsWith("broken")));
});

test("TDSEAL01 reads an independent Python cryptography reference export", async t => {
  // Python cryptography 51.0.1 HKDF(SHA256) and AESGCM. Key bytes 0..31,
  // salt 32..63, one record per role. Payloads are opaque test strings.
  const vector = JSON.parse(fs.readFileSync(new URL("./fixtures/tdseal01.json", import.meta.url)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-vector-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = dir + "/key";
  fs.writeFileSync(keyFile, Buffer.from(Array.from({ length: 32 }, (_, i) => i)), { mode: 0o600 });
  for (const [role, bytes] of Object.entries(vector)) {
    fs.writeFileSync(dir + "/" + role + ".enc", Buffer.from(bytes, "base64"));
  }
  const result = await decrypt(dir, dir + "/out", { keyFile });
  assert.equal(result.revision, "sha256:a3d0d327e10d844f26c3aa27ff0ee616c5cbf0799394fb5213b7d2fe06358682");
  for (const role of ["state", "memory"]) {
    assert.equal(fs.readFileSync(result.path + "/" + role, "utf8"), role);
  }
});
