import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dropUnused, openDisk, prepareDisk, lockDisk, diskIO, DiskFlushes } from "../lib/disk.mjs";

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

test("a disk on a card that cannot leave empty space out", async (t) => {
  const said = [], say = text => said.push(text), step = 1 << 20;
  const card = { say, step, stat: fd => ({ blocks: fs.fstatSync(fd).size / 512 }) };
  const file = tempDisk(t), disk = await openDisk(file, "4M", { ...card, room: () => 5 << 20 });
  fs.closeSync(disk.fd);
  assert.deepEqual([disk.size, disk.whole, disk.fresh], [4 << 20, true, true]);
  assert.match(said[0], /takes all .* now/);
  const full = tempDisk(t);
  await assert.rejects(openDisk(full, "4M", { ...card, room: () => 3 << 20 }), /smaller/);
  assert.equal(fs.existsSync(full), false);
  // An ordinary folder says nothing, however large the disk is. Windows takes the room.
  const usual = tempDisk(t), sparse = await openDisk(usual, "20G", { say: process.platform === "win32" ? say : assert.fail });
  assert.equal(fs.fstatSync(sparse.fd).size, sparse.size);
  if (process.platform !== "win32") assert.ok(!sparse.whole);
  fs.writeSync(sparse.fd, "x", 1 << 30);
  fs.closeSync(sparse.fd);
  await assert.rejects(openDisk(usual, "20G"), /ext4/);
  assert.equal(process.listenerCount("SIGHUP"), 0);
});

test("only a newly created file can be formatted", (t) => {
  const file = tempDisk(t);
  const disk = prepareDisk(file, "1.5MiB");
  try {
    assert.equal(disk.fresh, true);
    assert.equal(disk.size, 1572864);
    assert.equal(fs.fstatSync(disk.fd).size, disk.size);
    fs.writeSync(disk.fd, "somebody's data", 1 << 20);
  } finally {
    fs.closeSync(disk.fd);
  }
  assert.throws(() => prepareDisk(file, "20G"), /ext4/);
});

test("a new disk that was never formatted is not in the way later", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-disk-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "new.img"), disk = prepareDisk(file, "8M");
  // After a crash the file stays, and holds nothing.
  if (process.platform !== "win32") {
    const again = prepareDisk(file, "8M");
    fs.closeSync(again.fd);
    assert.equal(again.fresh, true);
    assert.throws(() => prepareDisk(file, "8M", { readOnly: true }), /not a recognized ext4 image/);
  }
  // Only zeros, but somebody wrote them: perhaps a disk with partitions.
  const other = path.join(dir, "other.img");
  fs.writeFileSync(other, Buffer.alloc(2 << 20));
  assert.throws(() => prepareDisk(other, "8M"), /not a recognized ext4 image/);
  const lock = await lockDisk(disk);
  dropUnused({ ...disk, used: true });
  assert.ok(fs.existsSync(file));
  dropUnused(disk);
  assert.equal(fs.existsSync(file), false);
  fs.closeSync(disk.fd);
  lock.close();
});

test("a second start leaves the new disk of the first alone", { skip: process.platform === "win32" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-disk-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "new.img"), first = prepareDisk(file, "8M"), lock = await lockDisk(first);
  const second = prepareDisk(file, "8M"), third = prepareDisk(file, "8M");
  t.after(() => [first, second, third].forEach(({ fd }) => fs.closeSync(fd)));
  await assert.rejects(lockDisk(second), { code: "EBUSY" });
  dropUnused(second);
  assert.ok(fs.existsSync(file));
  // The first one formats it and ends. Who saw it empty before must not format it again.
  fs.writeSync(first.fd, Buffer.from([1]), 0, 1, 1024);
  lock.close();
  const now = await lockDisk(third);
  t.after(() => now.close());
  assert.equal(third.fresh, false);
  dropUnused(third);
  assert.ok(fs.existsSync(file));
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

test("disk requests stay within the advertised capacity", (t) => {
  const disk = prepareDisk(tempDisk(t), "8K");
  t.after(() => fs.closeSync(disk.fd));
  for (const [off, len] of [[-1, 1], [1.5, 1], [0, NaN], [0, -1], [8192, 1], [8191, 2]]) {
    for (const op of ["read", "write"]) {
      assert.throws(() => diskIO(disk, op, off, len), /invalid disk range/);
    }
  }
  assert.throws(() => diskIO(disk, "write", 0, 2, Buffer.alloc(1)), /disk write/);
  assert.deepEqual(diskIO(disk, "read", 4096, 4096), Buffer.alloc(4096));
  fs.ftruncateSync(disk.fd, 4096);
  assert.throws(() => diskIO(disk, "read", 0, 8192), /short disk read/);
});

test("disk writes retry partial transfers and fail on zero progress", (t) => {
  const disk = prepareDisk(tempDisk(t), "8K");
  t.after(() => fs.closeSync(disk.fd));
  const write = fs.writeSync;
  const mock = t.mock.method(fs, "writeSync", (fd, buf, off, len, pos) =>
    write(fd, buf, off, Math.min(len, 512), pos));
  const data = Buffer.alloc(4096);
  data.write("last", 4092);
  diskIO(disk, "write", 4096, data.length, data);
  diskIO(disk, "flush");
  assert.deepEqual(diskIO(disk, "read", 4096, data.length), data);
  mock.mock.mockImplementation(() => 0);
  assert.throws(() => diskIO(disk, "write", 0, data.length, data), /short disk write/);
});

test("read-only users share a disk and keep writers out", async (t) => {
  const file = tempDisk(t);
  assert.throws(() => prepareDisk(file, "8M", { readOnly: true }), /does not exist/);
  assert.equal(fs.existsSync(file), false);
  const data = Buffer.alloc(1 << 20, 7);
  data.writeUInt16LE(0xef53, 1024 + 0x38);
  data.writeUInt32LE(0x40, 1024 + 0x60);
  fs.writeFileSync(file, data);
  const open = (readOnly) => {
    const disk = prepareDisk(file, "8M", { readOnly });
    t.after(() => fs.closeSync(disk.fd));
    return disk;
  };
  const [a, b, writer] = [open(true), open(true), open(false)];
  diskIO(a, "write", 512, 4, Buffer.from("mine"));
  diskIO(a, "flush");
  assert.equal(diskIO(a, "read", 512, 4).toString(), "mine");
  assert.ok(diskIO(b, "read", 0, data.length).equals(data));
  assert.ok(fs.readFileSync(file).equals(data));

  const locks = await Promise.all([a, b, open(true)].map((disk) => lockDisk(disk, { shared: true })));
  await assert.rejects(lockDisk(writer), /already in use/);
  // The remaining users keep the lock, whichever leaves first.
  for (const lock of locks.slice(0, 2)) {
    lock.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await assert.rejects(lockDisk(writer), /already in use/);
  }
  locks[2].close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const exclusive = await lockDisk(writer);
  await assert.rejects(lockDisk(a, { shared: true }), /already in use/);
  exclusive.close();
});

test("a flush is answered by a write that began after it arrived", async () => {
  const writes = [], answers = [];
  const flushes = new DiskFlushes(7, (number, error) => answers.push([number, error?.message]), (fd, done) => { assert.equal(fd, 7); writes.push(done); });
  await flushes.idle();
  flushes.add(1);
  flushes.add(2);
  flushes.add(3);
  assert.equal(writes.length, 1);
  let idle = false;
  const waiting = flushes.idle().then(() => { idle = true; });
  writes[0]();
  assert.deepEqual(answers, [[1, undefined]]);
  assert.equal(writes.length, 2); // 2 and 3 share the next one
  await new Promise(setImmediate);
  assert.equal(idle, false);
  writes[1](new Error("I/O error"));
  assert.deepEqual(answers.slice(1), [[2, "I/O error"], [3, "I/O error"]]);
  await waiting;
  flushes.add(4);
  assert.equal(writes.length, 3);
});

// As on macOS, where the sockets are files. Several start after a crash.
test("only one gets a disk that a crashed process had locked", { skip: process.platform === "win32" }, async t => {
  const file = tempDisk(t), before = Object.getOwnPropertyDescriptor(process, "platform");
  fs.writeFileSync(file, "x");
  t.after(() => Object.defineProperty(process, "platform", before));
  Object.defineProperty(process, "platform", { ...before, value: "darwin" });
  for (let round = 0; round < 20; round++) {
    const disks = Array.from({ length: 4 }, () => ({ path: file, fd: fs.openSync(file, "r+") }));
    const { dev, ino } = fs.fstatSync(disks[0].fd, { bigint: true }), socket = path.join(os.tmpdir(), `tinydock-${dev}-${ino}.sock`);
    // Node removes the file of a server that it closes, so this one is renamed for that moment.
    const crashed = net.createServer();
    await new Promise(resolve => crashed.listen(socket, resolve));
    fs.renameSync(socket, socket + ".kept");
    await new Promise(resolve => crashed.close(resolve));
    fs.renameSync(socket + ".kept", socket);
    const results = await Promise.allSettled(disks.map(disk => lockDisk(disk))), held = results.filter(({ status }) => status === "fulfilled");
    assert.equal(held.length, 1, `round ${round}`);
    for (const { value } of held) value.close();
    for (const { fd } of disks) fs.closeSync(fd);
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(path.basename(socket))), []);
  }
});
