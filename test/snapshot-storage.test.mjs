import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode, decode, validateState } from "../lib/snapshot/codec.mjs";
import { block, identity, imageDigest, parseIndex, sha, digest } from "../lib/snapshot/format.mjs";
import { filesystem, staging, transfer } from "../lib/snapshot/store.mjs";
import { layout, registry } from "../lib/snapshot/oci.mjs";
import { storageCommand } from "../lib/snapshot/transfer.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";
import { decodeTimings } from "../lib/snapshot/timing.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = {
    engine: "bochs", size: block + 65536, stack: 42, next: 2, monotonic: 100,
    fds: [{ fd: 3, path: "/pack/tdboot.img", flags: 0, position: 7 }],
    poll: { handle: 1, arg: 5, callback: 12 },
  };
  const emulatorFiles = [["bochs.wasm", "c".repeat(64)]];
  const meta = { node: process.version, arch: process.arch, platform: process.platform,
    emulatorFiles, emulator: digest(JSON.stringify(emulatorFiles)), image: "b".repeat(64), docker: false, ip: "" };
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
  assert.deepEqual(await decode(dir + "/out", m, size => ram = Buffer.alloc(size)), state);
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

test("metadata, memory framing and callbacks are bounded", async t => {
  const { dir, m, state } = fixture(t);
  assert.throws(() => validateState({ ...state, fds: [{ fd: 3, path: "/etc/passwd", flags: 0, position: 0 }] }, state.size));
  assert.throws(() => parseIndex(JSON.stringify({ ...m, heap: 2 ** 32 })));
  assert.throws(() => parseIndex(JSON.stringify({ ...m, warm: [] })), /Experimental warm snapshot/);
  const pack = fs.readFileSync(dir + "/memory");
  pack.writeUInt32LE(0xffffffff);
  fs.writeFileSync(dir + "/memory", pack);
  await assert.rejects(decode(dir, m, Buffer.alloc), /Invalid/);
});

test("large native state must pass both checks and validation before restore completes", async t => {
  const { dir, m, state } = fixture(t);
  const source = dir + "/large-state";
  fs.mkdirSync(source);
  const file = new Uint8Array(32 << 20);
  file[0] = 17;
  file[file.length - 1] = 42;
  state.padding = file; // Bochs state is small; extra fields exercise the worker path
  state.size += 65536;
  const manifest = encode(source, m, state, (_, n) => Buffer.alloc(n, 5));
  const profile = decodeTimings();
  const heap = Buffer.alloc(state.size);
  const restored = await decode(source, manifest, () => heap, profile);
  assert.equal(heap.at(-1), 5);
  assert.deepEqual(restored, state);
  const { partsMs } = profile.finish();
  assert.ok((os.availableParallelism() === 1 ? "stateHash" : "stateWait") in partsMs);

  const blobs = [{ ...manifest.blobs[0], digest: sha("wrong") }, manifest.blobs[1]];
  await assert.rejects(decode(source, { ...manifest, blobs }, Buffer.alloc), /checksum mismatch: state/);
  await assert.rejects(decode(source, { ...manifest, stateHash: sha("wrong") }, Buffer.alloc), /Invalid snapshot/);
  await assert.rejects(decode(source, { ...manifest, stateBytes: manifest.stateBytes + 1 }, Buffer.alloc), /Invalid snapshot/);
  await assert.rejects(decode(source, manifest, () => { throw new Error("allocation failed"); }), /allocation failed/);

  // Both streams are individually valid but describe different heap sizes.
  fs.copyFileSync(dir + "/memory", source + "/memory");
  const mixed = { ...manifest, heap: m.heap, memoryHash: m.memoryHash, blobs: [manifest.blobs[0], m.blobs[1]] };
  await assert.rejects(decode(source, mixed, Buffer.alloc), /Invalid snapshot/);
});

test("native restore verifies guest files before deserializing state", async t => {
  const { dir, m, state } = fixture(t);
  fs.mkdirSync(dir + "/rootfs/files", { recursive: true });
  for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", "rootfs/files/1"]) {
    fs.writeFileSync(dir + "/" + name, name);
  }
  const manifest = { ...m, image: imageDigest(dir) };
  manifest.id = identity(manifest);
  assert.deepEqual(await decode(dir, manifest, Buffer.alloc, undefined, { distDir: dir }), state);
  fs.appendFileSync(dir + "/rootfs/files/1", "changed");
  const timing = decodeTimings();
  await assert.rejects(decode(dir, manifest, Buffer.alloc, timing, { distDir: dir }), /Incompatible snapshot: image differs/);
  assert.equal(timing.finish().partsMs.deserialize, undefined);
});

test("v2 binds the ordered block digests and keeps v1 native and packed snapshots readable", async t => {
  const { pack } = await import("../lib/snapshot/packs.mjs");
  const { decodePacked } = await import("../lib/snapshot/codec.mjs");
  const { dir, m, state } = fixture(t);
  const frames = [Buffer.alloc(block, 1), Buffer.alloc(65536, 2)];
  const leaves = frames.map(bytes => Buffer.from(digest(bytes), "hex"));
  assert.equal(m.codec, "v8-zstd-v2");
  assert.equal(m.memoryHash, sha(Buffer.concat(leaves)));
  assert.notEqual(m.memoryHash, sha(Buffer.concat(leaves.reverse())));
  assert.throws(() => parseIndex(JSON.stringify({ ...m, codec: "v8-zstd-v1" })), /identity/);
  assert.throws(() => parseIndex(JSON.stringify({ ...m, codec: "v8-zstd-v3" })), /Unsupported/);

  const old = { ...m, codec: "v8-zstd-v1", memoryHash: sha(Buffer.concat(frames)) };
  old.id = identity(old);
  fs.writeFileSync(dir + "/manifest.json", JSON.stringify(old));
  assert.deepEqual(await decode(dir, old, Buffer.alloc), state);
  const packed = dir + "/packed";
  const { revision } = await pack(dir, packed);
  assert.deepEqual(decodePacked(packed, revision, old, Buffer.alloc), state);
});

test("zero blocks preserve checksums and clear dirty bytes in the original WASM pages", async t => {
  const { dir, m, state } = fixture(t);
  const source = dir + "/sparse";
  fs.mkdirSync(source);
  state.size = 16 * block + 65536;
  const manifest = encode(source, m, state, (_, length) => Buffer.alloc(length));
  const memory = new WebAssembly.Memory({ initial: 1 });
  const dirty = new Uint8Array(memory.buffer);
  dirty[65535] = 123;
  const profile = decodeTimings();
  const allocate = size => {
    memory.grow(size / 65536 - 1);
    return new Uint8Array(memory.buffer);
  };
  assert.deepEqual(await decode(source, manifest, allocate, profile, { zeroFrom: dirty.length }), state);
  assert.equal(new Uint8Array(memory.buffer)[65535], 0);
  assert.equal(profile.finish().copiedBytes, block);

  // A changed nonzero frame with a valid stored digest cannot impersonate
  // a zero frame, even when its destination is entirely fresh memory.
  const changed = dir + "/changed";
  fs.mkdirSync(changed);
  const other = encode(changed, m, state, (offset, length) => {
    const bytes = Buffer.alloc(length);
    if (offset === block) bytes[length - 1] = 1;
    return bytes;
  });
  await assert.rejects(decode(changed, { ...other, memoryHash: manifest.memoryHash },
    Buffer.alloc, undefined, { zeroFrom: 0 }), /RAM checksum/);
});

test("fresh WASM writes replace all three ranges even after short or failed preallocation", async t => {
  const { openZero, copyFreshBlock } = await import("../lib/snapshot/ram-copy.mjs");
  const { dir } = fixture(t);
  const bytes = Buffer.alloc(block, 17);
  bytes.fill(29, block / 2);
  bytes.fill(43, 3 * block / 4);
  const memory = new WebAssembly.Memory({ initial: 1 });
  memory.grow(block / 65536 + 1);
  const heap = new Uint8Array(memory.buffer);
  heap[65535] = 45;
  heap[65536 + block] = 46;
  const file = dir + "/short";
  fs.writeFileSync(file, "short");
  for (const mode of [null, "r", "a"]) {
    const fd = mode ? fs.openSync(file, mode) : openZero();
    if (fd === undefined) continue;
    try {
      heap.fill(0, 65536, 65536 + block);
      await copyFreshBlock(fd, heap, 65536, bytes);
      assert.ok(bytes.equals(heap.subarray(65536, 65536 + block)));
      assert.equal(heap[65535], 45);
      assert.equal(heap[65536 + block], 46);
    } finally { fs.closeSync(fd); }
  }
});

test("sparse WASM writes skip zero pages during both preallocation and copy", async t => {
  const { copyFreshBlock } = await import("../lib/snapshot/ram-copy.mjs");
  const { dir } = fixture(t);
  const page = 65536;
  const heap = new Uint8Array(new WebAssembly.Memory({ initial: block / page + 2 }).buffer);
  heap[page - 1] = 45;
  heap[page + block] = 46;
  // Nonzero file contents make any read into a skipped page visible.
  const file = dir + "/prefault";
  fs.writeFileSync(file, Buffer.alloc(block, 0xab));
  const fd = fs.openSync(file, "r");
  try {
    const bytes = Buffer.alloc(block);
    assert.equal(await copyFreshBlock(fd, heap, page, bytes), 0);
    for (const i of [0, 3, 15, 16, 20, 21, 39, 40, 42, 63]) {
      bytes[(i + 1) * page - 1] = i + 1;
    }
    assert.equal(await copyFreshBlock(fd, heap, page, bytes), 10 * page);
    assert.ok(bytes.equals(heap.subarray(page, page + block)));
    assert.equal(heap[page - 1], 45);
    assert.equal(heap[page + block], 46);
  } finally { fs.closeSync(fd); }
});

test("parallel RAM reader preserves zero frames and requires verified completion", async t => {
  const { parallelFrames } = await import("../lib/snapshot/memory-reader.mjs");
  const { dir, m, state } = fixture(t);
  const source = dir + "/parallel";
  fs.mkdirSync(source);
  state.size = 5 * block + 65536;
  const manifest = encode(source, m, state, (offset, n) => Buffer.alloc(n, offset / block));
  const file = source + "/memory";
  const data = fs.readFileSync(file);
  const zeroFrame = data.subarray(4, 4 + data.readUInt32LE());
  const options = { dir: source, size: state.size, blob: manifest.blobs[1], zeroFrame };
  const frames = await Array.fromAsync(parallelFrames(options));
  assert.equal(frames.length, 6);
  assert.equal(frames[0], null);
  for (let i = 1; i < frames.length; i++) {
    assert.ok(frames[i].equals(Buffer.alloc(i === 5 ? 65536 : block, i)));
  }
  // An early return must also stop the worker waiting for its next acknowledgement.
  const reader = parallelFrames(options);
  await reader.next();
  await reader.return();
  const read = blob => Array.fromAsync(parallelFrames({ ...options, blob }));
  await assert.rejects(read({ ...options.blob, digest: sha("wrong") }), /Memory pack checksum/);
  fs.appendFileSync(file, "!");
  await assert.rejects(read({ ...options.blob, size: data.length + 1 }), /trailing bytes/);
  data.writeUInt32LE(0xffffffff);
  fs.writeFileSync(file, data);
  await assert.rejects(read(options.blob), /Invalid snapshot/);
});

test("large native restores hash matching, copied and partial frames in order", async t => {
  const { dir, m, state } = fixture(t);
  const source = dir + "/large";
  fs.mkdirSync(source);
  state.size = 16 * block + 65536;
  const manifest = encode(source, m, state, (offset, n) => Buffer.alloc(n, offset / block));
  const profile = decodeTimings();
  const heap = Buffer.alloc(state.size);
  assert.deepEqual(await decode(source, manifest, () => heap, profile), state);
  const { partsMs, skippedBytes } = profile.finish();
  assert.equal(skippedBytes, block);
  assert.ok((os.availableParallelism() === 1 ? "ramHash" : "ramHashWait") in partsMs);
  for (let i = 0; i <= 16; i++) assert.equal(heap[i * block], i);
  assert.equal(heap.at(-1), 16);

  // Reuse a fully matching heap. Verification must still cover every frame.
  await assert.rejects(decode(source, { ...manifest, memoryHash: sha("wrong") }, () => heap), /RAM checksum/);
  const blobs = [manifest.blobs[0], { ...manifest.blobs[1], digest: sha("wrong") }];
  await assert.rejects(decode(source, { ...manifest, blobs }, () => heap), /Memory pack checksum/);
});

test("native decode checks both streams and rejects corrupt queued frames", async t => {
  const { dir, m } = fixture(t);
  const wrong = "sha256:" + "0".repeat(64);
  await assert.rejects(decode(dir, { ...m, memoryHash: wrong }, Buffer.alloc), /RAM checksum/);
  const blobs = [m.blobs[0], { ...m.blobs[1], digest: wrong }];
  await assert.rejects(decode(dir, { ...m, blobs }, Buffer.alloc), /Memory pack checksum/);

  const pack = fs.readFileSync(dir + "/memory");
  const second = 4 + pack.readUInt32LE();
  pack[second + 4] ^= 0xff;
  fs.writeFileSync(dir + "/memory", pack);
  await assert.rejects(decode(dir, m, Buffer.alloc), { code: "ZSTD_error_prefix_unknown" });
  // Both jobs can fail before the first result is consumed.
  pack[4] ^= 0xff;
  fs.writeFileSync(dir + "/memory", pack);
  await assert.rejects(decode(dir, m, Buffer.alloc));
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

test("cache CLI measures multiple revisions offline and removes only the requested one", t => {
  const { dir, m } = fixture(t);
  const root = path.join(dir, ".cache/tinydock/snapshots");
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", "cache", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir, TINYDOCK_DIST: "/missing" }, stdio: "pipe",
  });
  assert.equal(JSON.parse(cli("ls")).count, 0);
  assert.equal(fs.existsSync(root), false);
  const add = title => {
    const index = JSON.stringify({ ...m, title });
    const ref = sha(index);
    const dest = path.join(root, ref.slice(7));
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(dest + "/manifest.json", index);
    for (const role of ["state", "memory"]) fs.copyFileSync(dir + "/" + role, dest + "/" + role);
    return { ref, dest };
  };
  const a = add("first"), b = add("second");
  fs.mkdirSync(a.dest + ".partial-test");
  const { entries, ...usage } = JSON.parse(cli("ls"));
  assert.equal(entries.length, 2);
  assert.equal(usage.issues, 0);
  assert.equal(usage.bytes, entries[0].bytes + entries[1].bytes);
  assert.ok(usage.diskBytes > 0);
  assert.deepEqual(JSON.parse(cli("du")), usage);
  assert.throws(() => cli("rm", a.ref, b.ref));
  assert.throws(() => cli("rm", a.dest), /full cached/);
  assert.throws(() => cli("rm", "sha256:.."), /full cached/);
  fs.writeFileSync(a.dest + "/manifest.json", "{}");
  assert.equal(JSON.parse(cli("ls")).issues, 1);
  assert.equal(JSON.parse(cli("rm", a.ref)).removed, a.ref);
  assert.equal(fs.existsSync(a.dest), false);
  assert.equal(fs.existsSync(a.dest + ".partial-test"), true);
  assert.equal(JSON.parse(cli("ls")).entries[0].revision, b.ref);
  fs.writeFileSync(b.dest + "/keep", "important");
  assert.throws(() => cli("rm", b.ref), /Unexpected/);
  assert.equal(fs.readFileSync(b.dest + "/keep", "utf8"), "important");
  fs.symlinkSync(b.dest, a.dest);
  assert.throws(() => cli("rm", a.ref), /unsafe/);
  assert.equal(fs.existsSync(b.dest + "/manifest.json"), true);
});

test("benchmark counts a repeated RAM block once and rejects duplicates and corruption", t => {
  const { dir, m, state } = fixture(t);
  const next = dir + "/next";
  fs.mkdirSync(next);
  const changed = encode(next, m, state, (offset, n) => Buffer.alloc(n, offset ? 3 : 1));
  fs.writeFileSync(next + "/manifest.json", JSON.stringify(changed));
  const run = dest => execFileSync(process.execPath, ["tools/snapshot-benchmark.mjs", dir, dest],
    { encoding: "utf8", stdio: "pipe" });
  const result = JSON.parse(run(next));
  assert.equal(result.baselineBytes, [...m.blobs, ...changed.blobs].reduce((n, b) => n + b.size, 0));
  for (const row of result.snapshots[1].results) {
    assert.equal(row.memory.reusedRawBytes, block);
    assert.equal(row.memory.newChunks, 1);
    assert.equal(row.state.newBytes, 0);
    assert.equal(row.incrementalBytes, row.memory.newBytes + row.indexBytes);
  }
  assert.throws(() => run(dir), /distinct captures/);
  fs.appendFileSync(next + "/memory", "!");
  assert.throws(() => run(next), /Invalid snapshot/);
});

test("experimental packs round-trip exactly and survive removal of the base", async t => {
  const { pack, unpack, download, upload } = await import("../lib/snapshot/packs.mjs");
  const { dir, state, m } = fixture(t);
  const first = await pack(dir, dir + "/base");
  const base = { dir: dir + "/base", pin: first.revision };
  const changed = dir + "/changed";
  fs.mkdirSync(changed);
  const next = encode(changed, m, state, (offset, n) => Buffer.alloc(n, offset ? 3 : 1));
  fs.writeFileSync(changed + "/manifest.json", JSON.stringify(next));
  const result = await pack(changed, dir + "/packed", base);
  assert.ok(result.sharedBytes > 0);
  assert.equal(result.id, next.id);
  const remote = new Map();
  const store = {
    put({ digest }, bytes) { remote.set(digest, bytes); },
    read({ digest }) { return [remote.get(digest)]; },
  };
  await upload(dir + "/packed", result.revision, store);
  assert.equal([...remote.keys()].at(-1), result.revision);
  const warm = await download(store, result.revision, dir + "/warm", base);
  assert.equal(warm.bytes, result.newBytes);
  fs.rmSync(base.dir, { recursive: true });
  const restored = await unpack(dir + "/warm", result.revision, dir + "/out");
  assert.equal(restored.id, next.id);
  for (const name of ["manifest.json", "state", "memory"]) {
    assert.deepEqual(fs.readFileSync(dir + "/out/" + name), fs.readFileSync(changed + "/" + name));
  }
});

test("experimental pack corruption and interruption leave no published destination", async t => {
  const { pack, unpack, download, upload } = await import("../lib/snapshot/packs.mjs");
  const { dir } = fixture(t);
  const before = fs.readdirSync(dir);
  const controller = new AbortController();
  const interrupted = pack(dir, dir + "/aborted", null, controller.signal);
  controller.abort();
  await assert.rejects(interrupted, /abort/i);
  assert.deepEqual(fs.readdirSync(dir), before);
  const packed = dir + "/packed";
  const { revision } = await pack(dir, packed);
  const remote = new Map();
  await assert.rejects(upload(packed, revision, {
    put({ digest }) { assert.notEqual(digest, revision); throw new Error("offline"); },
  }), /offline/);
  await upload(packed, revision, { put({ digest }, data) { remote.set(digest, data); } });
  const key = remote.keys().next().value;
  remote.get(key)[0] ^= 1;
  await assert.rejects(download({ read: ({ digest }) => [remote.get(digest)] }, revision, dir + "/bad"), /digest mismatch/);
  fs.writeFileSync(packed + "/" + key.slice(7), remote.get(key));
  await assert.rejects(unpack(packed, revision, dir + "/out"), /Corrupt pack/);
  await assert.rejects(unpack(packed, "../escape", dir + "/out"), /Invalid pack digest/);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...before, "packed"].sort());
});

test("rolling boundaries match the reference hash across short tails and long runs", async () => {
  const { chunks } = await import("../lib/snapshot/chunks.mjs");
  const { createHash } = await import("node:crypto");
  const gear = Uint32Array.from({ length: 256 }, (_, i) =>
    createHash("sha256").update(Buffer.of(i)).digest().readUInt32LE());
  const raw = Buffer.alloc(block + 13);
  let seed = 7;
  for (let i = 0; i < block / 2; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raw[i] = seed >>> 24;
  }
  const expected = [];
  let start = 0, hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 1) + gear[raw[i]]) >>> 0;
    const length = i + 1 - start;
    if (i + 1 < raw.length && length < 1048576 && (length < 65536 || (hash & 0x1ffff))) continue;
    expected.push(length);
    start = i + 1;
    hash = 0;
  }
  const parts = [...chunks(raw)];
  assert.deepEqual(parts.map(c => c.length), expected);
  assert.deepEqual(Buffer.concat(parts), raw);
});

test("direct restore writes the exact RAM into a caller-owned heap and checks the entire stream", async t => {
  const { pack } = await import("../lib/snapshot/packs.mjs");
  const { decodePacked } = await import("../lib/snapshot/codec.mjs");
  const { dir, m, state } = fixture(t);
  const dest = dir + "/packed";
  const { revision } = await pack(dir, dest);
  const heap = Buffer.alloc(m.heap + 1, 42);
  const result = decodePacked(dest, revision, m, size => {
    assert.equal(size, m.heap);
    return heap;
  });
  assert.deepEqual(result, state);
  assert.deepEqual(heap.subarray(0, block), Buffer.alloc(block, 1));
  assert.deepEqual(heap.subarray(block, m.heap), Buffer.alloc(65536, 2));
  assert.equal(heap[m.heap], 42);
  assert.throws(() => decodePacked(dest, revision, { ...m, id: sha("other") }, assert.fail), /identity/);

  const index = JSON.parse(fs.readFileSync(dest + "/" + revision.slice(7)));
  const replace = () => {
    const data = JSON.stringify(index);
    const pin = sha(data);
    fs.writeFileSync(dest + "/" + pin.slice(7), data);
    return pin;
  };
  const manifest = JSON.parse(Buffer.from(index.manifest, "base64"));
  manifest.memoryHash = sha("different RAM");
  manifest.id = identity(manifest);
  index.manifest = Buffer.from(JSON.stringify(manifest)).toString("base64");
  assert.throws(() => decodePacked(dest, replace(), manifest, Buffer.alloc), /RAM checksum/);
  index.rows[0][1] = sha("different state chunk");
  assert.throws(() => decodePacked(dest, replace(), manifest, assert.fail), /Corrupt chunk/);
});

test("pack CLI requires explicit pins and verifies a linked revision without its base", t => {
  const { dir, m } = fixture(t);
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe" });
  const base = dir + "/base", next = dir + "/next";
  const { revision } = JSON.parse(cli("pack", dir, base));
  assert.throws(() => cli("pack", dir, next, "--base", base));
  assert.throws(() => cli("restore", base, "--pack-digest", "invalid"));
  const linked = JSON.parse(cli("pack", dir, next, "--base", base, "--base-digest", revision));
  assert.equal(linked.newBytes, linked.tableBytes);
  fs.rmSync(base, { recursive: true });
  assert.equal(JSON.parse(cli("verify", next, "--pack-digest", linked.revision)).id, m.id);
  assert.throws(() => cli("verify", next, "--pack-digest", sha("wrong")));
});

test("packed pulls check compatibility before reading payloads and clean up on cancellation", async t => {
  const { pack, download } = await import("../lib/snapshot/packs.mjs");
  const { dir, m } = fixture(t);
  const local = dir + "/local";
  const { revision } = await pack(dir, local);
  const dest = dir + "/download";
  const calls = [];
  const controller = new AbortController();
  const remote = {
    read({ digest }) {
      calls.push(digest);
      if (digest !== revision) controller.abort();
      return [fs.readFileSync(local + "/" + digest.slice(7))];
    },
  };
  await assert.rejects(download(remote, revision, dest, null, controller.signal,
    { node: "incompatible" }), /Incompatible snapshot: node/);
  assert.deepEqual(calls, [revision]);
  await assert.rejects(download(remote, revision, dest, null, controller.signal,
    { node: m.node }), /abort/i);
  assert.equal(calls.length, 3);
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith("download")), false);
});

test("packed S3 commands reject ambiguous references before opening a connection", () => {
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe" });
  const pin = sha("pack");
  const target = "s3://tinydock/tests";
  assert.throws(() => cli("pull", target, "--pack-dir", "unused"), /trusted/);
  assert.throws(() => cli("pull", target + "@" + pin, "--pack-dir", "unused", "--base", "base"), /--base-digest/);
  assert.throws(() => cli("pull", target + "@" + pin, "--pack-dir", pin), /new local pack directory/);
  assert.throws(() => cli("push", "unused", target + "@" + pin, "--pack-digest", pin), /pinned reference/);
  assert.throws(() => cli("push", "unused", "oci://example.org/team/image:v1", "--pack-digest", pin), /Expected s3/);
});

test("failed transfers wait for a pending file open before cleaning staging", async t => {
  const { dir } = fixture(t);
  const create = fs.createWriteStream;
  let closed = false;
  t.mock.method(fs, "createWriteStream", (file, options) => {
    const stream = create(file, { ...options, fs: {
      open: (...args) => setTimeout(() => fs.open(...args), 15),
      write: fs.write, close: fs.close,
    } });
    stream.once("close", () => { closed = true; });
    return stream;
  });
  const stage = staging(dir + "/out");
  async function* broken() { throw new Error("failed source"); }
  try {
    await assert.rejects(filesystem(stage.dir).put({ role: "state" }, broken()), /failed source/);
    assert.ok(closed);
  } finally { stage.cleanup(); }
});

test("incremental publication repairs missing packs, checks local bytes and respects cancellation", async t => {
  const { pack, upload } = await import("../lib/snapshot/packs.mjs");
  const { dir } = fixture(t);
  const local = dir + "/packed";
  const { revision, newBytes } = await pack(dir, local);
  const objects = new Map(), writes = [];
  const remote = {
    hasBlob: ({ digest }) => objects.has(digest),
    put({ digest }, bytes) {
      objects.set(digest, bytes);
      writes.push(digest);
    },
  };
  const first = await upload(local, revision, remote);
  assert.equal(first.bytes, newBytes);
  assert.equal(writes.at(-1), revision);
  const missing = writes[0];
  objects.delete(missing);
  writes.length = 0;
  const repaired = await upload(local, revision, remote);
  assert.deepEqual(writes, [missing]);
  assert.equal(repaired.bytes + repaired.skippedBytes, first.bytes);
  const repeated = await upload(local, revision, remote);
  assert.equal(repeated.bytes, 0);
  assert.equal(repeated.skippedObjects, first.objects);
  const forced = await upload(local, revision, { ...remote, hasBlob: assert.fail }, undefined, { reupload: true });
  assert.deepEqual(forced, first);
  const controller = new AbortController();
  await assert.rejects(upload(local, revision, {
    hasBlob() { controller.abort(); return false; }, put: assert.fail,
  }, controller.signal), /abort/i);
  fs.appendFileSync(local + "/" + missing.slice(7), "!");
  await assert.rejects(upload(local, revision, remote), /Corrupt pack/);
});

test("packing refuses incorrect base offsets even with a valid table pin", async t => {
  const { pack } = await import("../lib/snapshot/packs.mjs");
  const { dir } = fixture(t);
  const base = dir + "/base";
  const { revision } = await pack(dir, base);
  const table = JSON.parse(fs.readFileSync(base + "/" + revision.slice(7)));
  const state = table.rows[0], ram = table.rows[1];
  assert.equal(state[2], ram[2]);
  state[3] = ram[3];
  state[4] = ram[4];
  const data = JSON.stringify(table);
  const pin = sha(data);
  fs.writeFileSync(base + "/" + pin.slice(7), data);
  await assert.rejects(pack(dir, dir + "/next", { dir: base, pin }));
  assert.equal(fs.readdirSync(dir).some(f => f.startsWith("next")), false);
});

test("packed verification yields for cancellation before reporting success", async t => {
  const { pack } = await import("../lib/snapshot/packs.mjs");
  const { openPacks, verifyPacks } = await import("../lib/snapshot/pack-reader.mjs");
  const { dir } = fixture(t);
  const { revision } = await pack(dir, dir + "/packed");
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(verifyPacks(openPacks(dir + "/packed", revision), controller.signal), /abort/i);
});

test("snapshot inspect drains large JSON output through a pipe", t => {
  const { dir, m } = fixture(t);
  const extended = { ...m, extra: [Array(30000).fill(0)] };
  fs.writeFileSync(dir + "/manifest.json", JSON.stringify(extended));
  const result = execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", "inspect", dir], {
    encoding: "utf8", env: { ...process.env, TINYDOCK_DIST: "/missing" }, stdio: "pipe",
  });
  assert.deepEqual(JSON.parse(result).manifest, extended);
});

test("restore skips matching RAM and clears a dirty last byte even in a zero frame", async t => {
  const { pack } = await import("../lib/snapshot/packs.mjs");
  const { decodePacked } = await import("../lib/snapshot/codec.mjs");
  const { dir, state, m } = fixture(t);
  const source = dir + "/zero";
  fs.mkdirSync(source);
  const manifest = encode(source, m, state, (_, length) => Buffer.alloc(length));
  fs.writeFileSync(source + "/manifest.json", JSON.stringify(manifest));
  const dest = dir + "/packed";
  const { revision } = await pack(source, dest);
  for (const [part, restore] of Object.entries({
    ramWait: (allocate, profile) => decode(source, manifest, allocate, profile),
    ramDecompress: (allocate, profile) => decodePacked(dest, revision, manifest, allocate, profile),
  })) {
    const heap = new Uint8Array(new WebAssembly.Memory({ initial: state.size / 65536 }).buffer);
    heap[state.size - 1] = 42;
    const writes = t.mock.method(heap, "set");
    const profile = decodeTimings();
    assert.deepEqual(await restore(() => heap, profile), state);
    const { partsMs, copiedBytes, skippedBytes } = profile.finish();
    assert.equal(copiedBytes, 65536);
    assert.equal(skippedBytes, block);
    for (const name of ["read", "storedHash", "stateDecompress", part, "ramHash",
      "ramCompare", "ramCopy", "allocate", "deserialize", "stateHash"]) {
      assert.ok(partsMs[name] >= 0, name);
    }
    assert.equal(writes.mock.callCount(), 1);
    assert.equal(writes.mock.calls[0].arguments[1], block);
    assert.equal(heap[state.size - 1], 0);
  }
});

test("snapshot help and argument errors work without a guest image", () => {
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe", env: { ...process.env, TINYDOCK_DIST: "/missing" } });
  assert.match(cli("-h"), /snapshot restore/);
  for (const [args, expected] of [
    [["save", "dir", "--no-docker", "--pull", "alpine"], /--pull is for save, with Docker/],
    [["restore", "--unknown"], /unknown option --unknown/],
    [["cache", "clear"], /cache ls, du or rm/],
    [["pack", "dir", "out", "--base", "base"], /--base-digest/],
  ]) {
    assert.throws(() => cli(...args), error => {
      assert.equal(error.status, 2);
      assert.match(error.stderr, expected);
      assert.match(error.stderr, /snapshot --help/);
      assert.doesNotMatch(error.stderr, /at file:/);
      return true;
    });
  }
});

test("native aliases bind an exact manifest and never replace names or delete snapshots", async t => {
  const { dir, m } = fixture(t);
  const { alias, aliases, unalias, restore } = await import("tinydock/snapshot");
  t.mock.method(os, "homedir", () => dir);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe", env: { ...process.env, HOME: dir, USERPROFILE: dir } }));
  const file = path.join(dir, "manifest.json");
  const entry = await alias("demo", dir);
  assert.equal(entry.revision, sha(fs.readFileSync(file)));
  assert.deepEqual(cli("aliases"), [entry]);
  assert.equal(cli("verify", "@demo").id, m.id);
  assert.equal(cli("inspect", "@demo").revision, entry.revision);
  assert.equal(cli("copy", "@demo", dir + "/copy").source, entry.revision);
  assert.equal(cli("pack", "@demo", dir + "/packed").id, m.id);
  await assert.rejects(alias("demo", dir), new RegExp(entry.revision));
  await assert.rejects(alias("../bad", dir), /Invalid alias/);
  fs.writeFileSync(file, JSON.stringify({ ...m, title: "replacement" }));
  await assert.rejects(restore("@demo"), /Snapshot changed/);
  assert.throws(() => cli("verify", "@demo"), /Snapshot changed/);
  assert.deepEqual(cli("unalias", "demo"), entry);
  assert.deepEqual(await aliases(), []);
  assert.ok(fs.existsSync(file));
  const next = cli("alias", "demo", dir);
  assert.notEqual(next.revision, entry.revision);
  assert.deepEqual(await unalias("demo"), next);
});

test("public API rejects invalid options and pre-aborted calls before starting a VM", async () => {
  const { save, restore } = await import("tinydock/snapshot");
  const signal = AbortSignal.abort();
  await assert.rejects(save("unused", { signal }), { name: "AbortError" });
  await assert.rejects(restore("unused", { signal }), { name: "AbortError" });
  await assert.rejects(save("unused", { docker: false, pull: "alpine" }), /with Docker/);
  await assert.rejects(save("unused", { docker: true, warm: {} }), /warm connections/);
  await assert.rejects(save("@demo"), /directory/);
  await assert.rejects(restore("unused", { map: ["5432:25432"], autoForward: false }), /forwarding/);
  await assert.rejects(restore("unused", { packDigest: "bad" }), /digest/);
});

test("packed aliases keep their digest through inspection and full verification", async t => {
  const { dir, m } = fixture(t);
  const { alias, aliases, unalias, restore } = await import("tinydock/snapshot");
  const { pack } = await import("../lib/snapshot/packs.mjs");
  t.mock.method(os, "homedir", () => dir);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args],
    { encoding: "utf8", stdio: "pipe", env: { ...process.env, HOME: dir, USERPROFILE: dir, TINYDOCK_DIST: "/missing" } }));
  const dest = path.join(dir, "packed");
  const { revision } = await pack(dir, dest);
  await assert.rejects(alias("missing", dest, { packDigest: sha("wrong") }), /ENOENT/);
  assert.deepEqual(await aliases(), []);
  const entry = cli("alias", "demo", dest, "--pack-digest", revision);
  assert.deepEqual(entry, { name: "demo", kind: "pack", dir: dest, revision });
  assert.deepEqual(cli("inspect", "@demo"), cli("inspect", dest, "--pack-digest", revision));
  assert.equal(cli("inspect", "@demo").manifest.id, m.id);
  assert.deepEqual(cli("verify", "@demo"), cli("verify", dest, "--pack-digest", revision));
  await assert.rejects(restore("@demo", { packDigest: sha("override") }), /digest/);
  assert.throws(() => cli("verify", "@demo", "--pack-digest", revision), /--pack-digest/);
  assert.throws(() => cli("copy", "@demo", dir + "/copy"), /Packed aliases/);
  assert.throws(() => cli("pack", "@demo", dir + "/new"), /repack/);
  const table = dest + "/" + revision.slice(7);
  const { rows } = JSON.parse(fs.readFileSync(table));
  fs.appendFileSync(dest + "/" + rows[0][2].slice(7), "bad");
  assert.throws(() => cli("verify", "@demo"), /Corrupt pack/);
  fs.appendFileSync(table, "bad");
  await assert.rejects(restore("@demo"), /Corrupt pack/);
  assert.deepEqual(await unalias("demo"), entry);
  assert.ok(fs.existsSync(table));
});

test("malformed registry tokens are rejected without echoing their contents", t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, TINYDOCK_REGISTRY_HOST: "example.org", TINYDOCK_REGISTRY_TOKEN: "private\nvalue" };
  assert.throws(() => registry("oci://example.org/demo:test"), { message: "Invalid registry token" });
});

test("plaintext push uses only verified bytes when the source changes during upload", async t => {
  const { dir, m } = fixture(t);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, TINYDOCK_S3_ACCESS_KEY_ID: "test", TINYDOCK_S3_SECRET_ACCESS_KEY: "test" };
  t.mock.method(os, "tmpdir", () => dir);
  const file = dir + "/memory";
  const original = fs.readFileSync(file);
  let uploaded;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    fs.writeFileSync(file, Buffer.alloc(original.length, 13));
    const bytes = Buffer.from(await new Response(opts.body).arrayBuffer());
    if (url.pathname.endsWith(m.blobs[1].digest.slice(7))) uploaded = bytes;
    return new Response(null);
  });
  await storageCommand(["push", dir, "s3://tinydock/demo"]);
  assert.deepEqual(uploaded, original);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith("td-push-")));
});

test("parallel V2 verification preserves sparse frame order and the short final leaf", async () => {
  const { parallelDigest } = await import("../lib/snapshot/parallel-digest.mjs");
  const { ramDigest } = await import("../lib/snapshot/ram-digest.mjs");
  const { blockCodec } = await import("../lib/snapshot/format.mjs");
  for (const sequence of [[0, 0], [1, 0, 2, 0, 0, 3, 4, 5, 0, 6, 7]]) {
    const expected = ramDigest(blockCodec);
    const actual = parallelDigest();
    try {
      for (const value of sequence) {
        const bytes = Buffer.alloc(value === 7 ? 65536 : block, value);
        expected.update(bytes);
        await actual.update(value ? bytes : null);
      }
      assert.equal(await actual.digest(), "sha256:" + expected.digest("hex"));
    } finally { await actual.close(); }
  }
});

test("two processes can pull the same snapshot at once", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-pulls-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const text = execFileSync(process.execPath, ["test/fixtures/two-pulls.mjs", home], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.deepEqual(JSON.parse(text), [true, true]);
});

test("a damaged alias does not hide the others, and the folder of a fixture can be checked", async t => {
  const { dir, m } = fixture(t), { alias, aliases, unalias } = await import("tinydock/snapshot");
  const { storageCommand } = await import("../lib/snapshot/transfer.mjs");
  t.mock.method(os, "homedir", () => dir);
  await alias("good", dir);
  await alias("bad", dir);
  fs.writeFileSync(path.join(dir, ".tinydock/aliases/bad.json"), "");
  const [bad, good] = await aliases();
  assert.match(bad.problem, /damaged/);
  assert.equal(good.dir, dir);
  await assert.rejects(alias("bad", dir), /unalias bad/);
  await unalias("bad");
  assert.deepEqual((await aliases()).map(({ name }) => name), ["good"]);
  await assert.rejects(unalias("bad"), /no alias @bad/);

  const root = path.join(dir, "fixture"), build = path.join(root, "0123456789abcdef");
  fs.mkdirSync(build, { recursive: true });
  for (const name of ["manifest.json", ...m.blobs.map(({ role }) => role)]) fs.copyFileSync(path.join(dir, name), path.join(build, name));
  assert.equal((await storageCommand(["verify", root], "", new AbortController().signal)).id, m.id);
  assert.equal((await alias("tests", root)).dir, build);
});
