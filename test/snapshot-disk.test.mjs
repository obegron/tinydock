import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diskBlock, diskIO } from "../lib/disk.mjs";
import { openSavedDisk, saveDisk, verifyDisk } from "../lib/snapshot/disk.mjs";

const size = 5 * 1024 * 1024 + 8192; // the last block is partial
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "data.img"), saved = path.join(dir, "saved");
  const data = Buffer.alloc(size);
  for (const [at, length] of [[0, 5000], [diskBlock * 3 + 77, 300000], [size - 100, 100]]) data.fill("tinydock!", at, at + length);
  fs.writeFileSync(source, Buffer.concat([data, Buffer.alloc(100)])); // an odd tail is not part of the disk
  fs.mkdirSync(saved);
  const fd = fs.openSync(source, "r+");
  try {
    return { data, source, saved, disk: await saveDisk({ path: source, fd, size }, saved) };
  } finally { fs.closeSync(fd); }
}
function open(t, saved, disk) {
  const d = openSavedDisk(saved, disk);
  t.after(() => fs.closeSync(d.fd));
  return d;
}

test("a saved disk is an exact, private copy", async t => {
  const { data, saved, disk } = await fixture(t);
  const image = path.join(saved, "disk.img");
  assert.ok(fs.readFileSync(image).equals(data));
  if (process.platform !== "win32") assert.equal(fs.statSync(image).mode & 0o777, 0o600);
  assert.equal(await verifyDisk(saved, disk), size);
});

test("restores read the saved disk and keep their own writes", async t => {
  const { data, saved, disk } = await fixture(t);
  const [a, b] = [open(t, saved, disk), open(t, saved, disk)], model = Buffer.from(data);
  let seed = 7;
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 400; i++) {
    const offset = random(size / 512) * 512, length = Math.min(size - offset, (1 + random(600)) * 512);
    if (i % 2) {
      const bytes = Buffer.alloc(length, i);
      diskIO(a, "write", offset, length, bytes);
      bytes.copy(model, offset);
    } else {
      // The emulator passes a plain view of its heap.
      const heap = new Uint8Array(length + 16);
      diskIO(a, "read", offset, length, heap.subarray(16));
      assert.ok(model.subarray(offset, offset + length).equals(heap.subarray(16)), `read ${i}`);
    }
  }
  diskIO(a, "flush");
  assert.ok(diskIO(b, "read", 0, size).equals(data), "another restore sees the saved data");
  assert.ok(fs.readFileSync(path.join(saved, "disk.img")).equals(data), "the snapshot is not written to");
  assert.throws(() => diskIO(a, "read", size - 512, 1024), /invalid disk range/);
});

test("a damaged disk is reported for the damaged block only", async t => {
  const { saved, disk } = await fixture(t);
  const image = path.join(saved, "disk.img"), fd = fs.openSync(image, "r+");
  fs.writeSync(fd, "X", diskBlock * 3 + 5000);
  fs.closeSync(fd);
  const d = open(t, saved, disk);
  diskIO(d, "read", 0, 4096);
  assert.throws(() => diskIO(d, "read", diskBlock * 3, 4096), /damaged/);
  assert.throws(() => diskIO(d, "write", diskBlock * 3 + 512, 512, Buffer.alloc(512)), /damaged/, "also when a write needs its surroundings");
  await assert.rejects(verifyDisk(saved, disk), /checksum mismatch: disk.img/);
  fs.truncateSync(image, size - 4096);
  assert.throws(() => openSavedDisk(saved, disk), /wrong size/);
  fs.appendFileSync(path.join(saved, "disk.sums"), "x");
  assert.throws(() => openSavedDisk(saved, disk), /checksums/);
});

// Windows does not let anybody replace an open file.
test("a disk that was replaced meanwhile is not saved", { skip: process.platform === "win32" }, async t => {
  const { source, saved } = await fixture(t), fd = fs.openSync(source, "r+"), dir = path.join(saved, "again");
  t.after(() => fs.closeSync(fd));
  fs.mkdirSync(dir);
  fs.copyFileSync(source, source + ".new");
  fs.renameSync(source + ".new", source);
  await assert.rejects(saveDisk({ path: source, fd, size }, dir), /was replaced while the VM used it/);
});
