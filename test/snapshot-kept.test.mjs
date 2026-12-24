import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { decode, encode } from "../lib/snapshot/codec.mjs";
import { block } from "../lib/snapshot/format.mjs";
import { keepMemory } from "../lib/snapshot/kept.mjs";

const linux = { skip: process.platform !== "linux" && "needs /dev/shm" };

// A VM image, as far as it matters here.
function image(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "rootfs/files"), { recursive: true });
  for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", "rootfs/files/0000000000000001"]) fs.writeFileSync(path.join(dir, name), "1");
  return dir;
}

// Four blocks: data, zeros, data that starts with zeros, and a short last one.
function snapshot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-kept-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const heap = Buffer.alloc(3 * block + 65536);
  heap.fill("abc", 0, block); heap.fill(7, 2 * block + 9000, 3 * block); heap.fill(9, 3 * block);
  const state = { engine: "bochs", size: heap.length, stack: 1024, monotonic: 1, next: 2, fds: [],
    poll: { handle: 1, arg: 0, callback: 0 } };
  const emulatorFiles = [["bochs.wasm", "c".repeat(64)]];
  const manifest = encode(dir, { node: process.version, arch: process.arch, platform: process.platform,
    emulatorFiles,
    emulator: createHash("sha256").update(JSON.stringify(emulatorFiles)).digest("hex"), image: "b".repeat(64), docker: false, ip: "" }, state, (offset, n) => heap.subarray(offset, offset + n));
  return { dir, heap, manifest };
}
async function restore({ dir, manifest }, keep, dirty = 0) {
  const memory = Buffer.alloc(manifest.heap);
  memory.fill(1, 0, dirty); // what the emulator wrote before the restore
  await decode(dir, manifest, () => memory, undefined, { zeroFrom: dirty, keep: keep?.data });
  if (keep?.data.done) keep.filled(keep.data.done);
  return memory;
}

test("a second restore uses the kept memory", linux, async t => {
  const s = snapshot(t), dist = image(t), first = keepMemory(s.manifest, dist);
  assert.equal(first.data.index, undefined);
  assert.equal(keepMemory(s.manifest, dist), undefined, "one that starts meanwhile restores as usual");
  assert.ok((await restore(s, first)).equals(s.heap));
  // It does not read the snapshot's memory again.
  fs.writeFileSync(path.join(s.dir, "memory"), "gone");
  const second = keepMemory(s.manifest, dist, { idle: 20 });
  assert.deepEqual([...second.data.index], [0, -1, 1, 2]);
  assert.ok((await restore(s, second, 2 * block)).equals(s.heap));
  assert.equal(keepMemory(s.manifest, image(t)).data.index, undefined);
  // A changed image has to be checked again, also with the same size.
  const file = path.join(dist, "rootfs/files/0000000000000001"), { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, "2");
  assert.equal(keepMemory(s.manifest, dist).data.index, undefined);
  fs.writeFileSync(file, "1");
  fs.utimesSync(file, atime, mtime);
  first.release(); first.release(); second.release();
  await sleep(60);
  const later = keepMemory(s.manifest, dist);
  assert.equal(later.data.index, undefined, "forgotten after the last VM");
  later.release();
});

test("nothing is kept of a snapshot with an error, or without room", linux, async t => {
  const s = snapshot(t), dist = image(t), file = path.join(s.dir, "memory"), bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
  const keep = keepMemory(s.manifest, dist);
  await assert.rejects(restore(s, keep));
  assert.equal(keep.data.done, undefined);
  keep.release();
  const again = keepMemory(s.manifest, dist);
  assert.equal(again.data.index, undefined);
  again.release();
  assert.equal(keepMemory(s.manifest, dist, { free: s.manifest.heap }), undefined);
});

test("a file that cannot be written does not stop the restore", linux, async t => {
  const s = snapshot(t), dist = image(t), fd = fs.openSync("/dev/full", "w"), keep = { data: { fd } };
  try {
    assert.ok((await restore(s, keep)).equals(s.heap));
    assert.equal(keep.data.done, undefined);
    assert.equal(keep.data.finished, true);
  } finally { fs.closeSync(fd); }
  // It is not tried again. This stays so, therefore the last test.
  const first = keepMemory(s.manifest, dist);
  first.filled(undefined);
  first.release();
  assert.equal(keepMemory(s.manifest, dist), undefined);
});
