import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareDisk, lockDisk } from "../lib/disk.mjs";

function tempDisk(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "data.img");
}

test("invalid sizes leave no file behind", (t) => {
  const file = tempDisk(t);
  for (const size of ["", "0", "1K", "1.2.3G", "-8M", "999999999T"]) {
    assert.throws(() => prepareDisk(file, size), /invalid --disk-size/);
    assert.equal(fs.existsSync(file), false);
  }
});

test("only a newly created file can be formatted", (t) => {
  const file = tempDisk(t);
  const disk = prepareDisk(file, "1.5MiB");
  try {
    assert.equal(disk.fresh, true);
    assert.equal(disk.size, 1572864);
    assert.equal(fs.fstatSync(disk.fd).size, disk.size);
  } finally {
    fs.closeSync(disk.fd);
  }
  assert.throws(() => prepareDisk(file, "20G"), /ext4/);
});

test("rejects unrelated files and directories without changing them", (t) => {
  const file = tempDisk(t);
  assert.throws(() => prepareDisk(path.dirname(file), "20G"), /regular file/);
  for (const data of [Buffer.alloc(0), Buffer.alloc(8192, 42)]) {
    fs.writeFileSync(file, data);
    assert.throws(() => prepareDisk(file, "20G"), /ext4/);
    assert.deepEqual(fs.readFileSync(file), data);
  }
});

test("recognizes the ext4 header and preserves the existing size", (t) => {
  const file = tempDisk(t);
  const data = Buffer.alloc(8193);
  data.writeUInt16LE(0xef53, 1024 + 0x38);
  fs.writeFileSync(file, data);
  assert.throws(() => prepareDisk(file, "20G"), /ext4/);
  data.writeUInt32LE(0x40, 1024 + 0x60);
  fs.writeFileSync(file, data);
  const disk = prepareDisk(file, "20G");
  try {
    assert.equal(disk.fresh, false);
    assert.equal(disk.size, 8192);
    assert.deepEqual(fs.readFileSync(file), data);
  } finally {
    fs.closeSync(disk.fd);
  }
});

test("a disk stays locked across hard links until released", async (t) => {
  const file = tempDisk(t);
  const disk = prepareDisk(file, "8M");
  fs.linkSync(file, file + ".link");
  const alias = { path: file + ".link", fd: fs.openSync(file + ".link", "r+") };
  t.after(() => {
    fs.closeSync(disk.fd);
    fs.closeSync(alias.fd);
  });
  const lock = await lockDisk(disk);
  try {
    await assert.rejects(lockDisk(alias), /already in use/);
  } finally {
    lock.close();
  }
  (await lockDisk(alias)).close();
});
