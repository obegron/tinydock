import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode, decode, validateState } from "../lib/snapshot/codec.mjs";
import { block, identity, parseIndex, sha, digest, emulator } from "../lib/snapshot/format.mjs";
import { filesystem, staging, transfer } from "../lib/snapshot/store.mjs";
import { layout, registry } from "../lib/snapshot/oci.mjs";
import { storageCommand } from "../lib/snapshot/transfer.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = {
    size: block + 65536, stack: 42, next: 2, nextFile: 2, files: { 1: new Uint8Array([5]) },
    timers: [[7, 101, 2]], monotonic: 100, poll: { handle: 1, arg: 5, callback: 12 },
  };
  const meta = { node: process.version, arch: process.arch, platform: process.platform,
    emulator: digest(JSON.stringify(emulator)), image: "b".repeat(64), docker: false, ip: "" };
  const m = encode(dir, meta, state, (offset, n) => Buffer.alloc(n, offset ? 2 : 1));
  fs.writeFileSync(dir + "/manifest.json", JSON.stringify(m));
  return { dir, m, state };
}

test("native to OCI to native works without an emulator, preserving logical and byte identities", async t => {
  const { dir, m, state } = fixture(t);
  const target = "oci-layout://" + dir + "/layout";
  const signal = new AbortController().signal;
  const first = await storageCommand(["copy", dir, target], "", signal);
  const second = await storageCommand(["copy", target, dir + "/out"], "", signal);
  assert.equal(first.id, second.id);
  assert.equal(first.revision, second.source);
  assert.notEqual(first.revision, m.id);
  assert.equal(identity({ ...m, title: "different", blobs: [] }), m.id);
  for (const name of ["manifest.json", "state", "memory"]) {
    assert.deepEqual(fs.readFileSync(dir + "/" + name), fs.readFileSync(dir + "/out/" + name));
  }
  let ram;
  assert.deepEqual(decode(dir + "/out", m, size => ram = Buffer.alloc(size)), state);
  assert.equal(ram[0], 1);
  assert.equal(ram[block], 2);
});

test("corruption, cancellation and incompatible runtimes never publish a partial destination", async t => {
  const { dir } = fixture(t);
  const dest = dir + "/copy";
  const args = ["copy", dir, dest];
  await assert.rejects(storageCommand(args, "", AbortSignal.abort()), /abort/i);
  const reader = filesystem(dir);
  reader.read = () => assert.fail("read payload before compatibility check");
  await assert.rejects(transfer(reader, {}, { expected: { node: "wrong" } }), /Incompatible/);
  fs.appendFileSync(dir + "/memory", "!");
  await assert.rejects(storageCommand(args, "", new AbortController().signal), /Oversized/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["manifest.json","memory","state"]);
  assert.throws(() => staging(dir), /exists/);
});

test("metadata, memory framing and callbacks are bounded", t => {
  const { dir, m, state } = fixture(t);
  assert.throws(() => validateState({ ...state, timers: [[7,0,Infinity]] }, state.size));
  assert.throws(() => parseIndex(JSON.stringify({ ...m, heap: 2 ** 32 })));
  const pack = fs.readFileSync(dir + "/memory");
  pack.writeUInt32LE(0xffffffff);
  fs.writeFileSync(dir + "/memory", pack);
  assert.throws(() => decode(dir, m, Buffer.alloc), /Invalid/);
});

test("reject an OCI layer substitution even with a recomputed manifest digest", async t => {
  const { dir } = fixture(t);
  const root = dir + "/layout";
  await transfer(filesystem(dir), layout(root));
  const index = JSON.parse(fs.readFileSync(root + "/index.json"));
  const ref = index.manifests[0];
  const base = root + "/blobs/sha256/";
  const manifest = JSON.parse(fs.readFileSync(base + ref.digest.slice(7)));
  manifest.layers.reverse();
  const bytes = JSON.stringify(manifest);
  ref.digest = sha(bytes);
  fs.writeFileSync(base + ref.digest.slice(7), bytes);
  fs.writeFileSync(root + "/index.json", JSON.stringify(index));
  await assert.rejects(layout(root).resolve(), /layer mismatch/);
});

test("refuse tag-only pulls and unpinned registry redirects", async t => {
  const ref = "oci://example.org/team/image:latest";
  await assert.rejects(storageCommand(["pull",ref], "", new AbortController().signal), /trusted/);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, opts) => {
    assert.equal(opts.redirect, "error");
    return new Response(null, { status: 202, headers: { location: "https://other.example/upload" } });
  };
  await assert.rejects(registry(ref).put({ digest: sha("a"), size: 1 }, "a"), /destination/);
});

test("capture rejects an active job or shared file", async () => {
  const vm = new SnapshotVM({ manifest: { docker: false } });
  vm.phase = "ready";
  vm.jobs.set("job", {});
  await assert.rejects(vm.capture("unused"), /idle/);
  vm.jobs.clear();
  vm.files.add("file");
  await assert.rejects(vm.capture("unused"), /idle/);
});

test("verify streams native and layout payloads without a distribution and catches same-size corruption", async t => {
  const { dir, m } = fixture(t);
  const target = "oci-layout://" + dir + "/layout";
  const signal = new AbortController().signal;
  const copied = await storageCommand(["copy", dir, target], "", signal);
  const verify = ref => storageCommand(["verify", ref], "", signal);
  const bytes = m.blobs[0].size + m.blobs[1].size;
  assert.deepEqual(await verify(dir), { id: m.id, revision: copied.source, verifiedBytes: bytes });
  assert.deepEqual(await verify(target), { id: m.id, revision: copied.revision, verifiedBytes: bytes });
  await assert.rejects(verify("oci://example.org/team/image:latest"), /pinned digest/);
  const state = fs.readFileSync(dir + "/state");
  state[0] ^= 1;
  fs.writeFileSync(dir + "/state", state);
  await assert.rejects(verify(dir), /Corrupt state/);
  assert.throws(() => parseIndex(JSON.stringify({ ...m, stateBytes: -1 })));
});

test("registry tokens are restricted to the configured HTTPS host and port", async t => {
  const original = globalThis.fetch;
  const env = process.env;
  t.after(() => {
    globalThis.fetch = original;
    process.env = env;
  });
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push([url.origin, opts.headers.Authorization]);
    return new Response(null, { status: 404 });
  };
  for (const host of ["example.org:4433", "example.org", "127.0.0.1:5000"]) {
    process.env = { ...env, TINYDOCK_REGISTRY_TOKEN: "test",
      TINYDOCK_REGISTRY_HOST: host.startsWith("127.") ? host : "example.org:4433" };
    await registry("oci://" + host + "/team/image:test").has({ digest: sha("blob") });
  }
  assert.deepEqual(calls, [
    ["https://example.org:4433", "Bearer test"],
    ["https://example.org", undefined],
    ["http://127.0.0.1:5000", undefined],
  ]);
});
