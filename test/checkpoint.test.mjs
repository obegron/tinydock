import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DiskUndo, SavedMemory } from "../lib/checkpoint.mjs";

const page = 64 << 10;

test("memory goes back, also what was zero and what is new", () => {
  const heap = new Uint8Array(1100 * page + 100);
  for (let i = 0; i < 1100; i += 1) heap[i * page + i] = i % 255 + 1;
  heap.fill(0, 5 * page, 6 * page);
  heap[heap.length - 1] = 9;
  const before = heap.slice(), saved = new SavedMemory(heap);
  assert.equal(saved.bytes, 1100 * page);
  assert.equal(saved.restore(heap), 0);
  const grown = new Uint8Array(heap.length - 100 + 3 * page);
  grown.set(heap);
  grown[0] = 77; grown[5 * page + 3] = 1; grown.fill(0, 1090 * page, 1091 * page); grown[grown.length - 1] = 4;
  for (let round = 0; round < 2; round++) {
    assert.equal(saved.restore(grown), round ? 0 : 4 * page);
    assert.ok(Buffer.from(grown.buffer, 0, before.length).equals(before));
    assert.ok(grown.subarray(before.length).every(byte => byte === 0));
  }
});

test("the disk goes back, again and again", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-undo-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const disk = Buffer.alloc(3 * page + 4096);
  for (let i = 0; i < disk.length; i++) disk[i] = i % 251;
  const before = Buffer.from(disk);
  const undo = new DiskUndo({ size: disk.length, open: () => fs.openSync(path.join(dir, "undo"), "wx+"),
    read: (bytes, offset) => disk.copy(bytes, 0, offset), write: (bytes, offset) => bytes.copy(disk, offset) });
  for (const writes of [[[0, 10], [page - 5, 10], [3 * page + 4000, 96]], [[2 * page, page], [2 * page + 7, 3]], []]) {
    for (const [offset, length] of writes) { undo.before(offset, length); disk.fill(255, offset, offset + length); }
    undo.restore();
    assert.ok(disk.equals(before));
  }
  undo.close();
});
