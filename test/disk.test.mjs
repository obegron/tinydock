import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { openDisk, lockDisk, diskIO, DiskFlushes } from "../lib/disk.mjs";

function tempDisk(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "data.img");
}

// What mkfs.ext4 leaves at the start, as far as tinydock looks
function format(disk, { log = 2 } = {}) {
  const bytes = Buffer.alloc(4096);
  bytes.writeUInt16LE(0xef53, 1024 + 0x38);
  bytes.writeUInt32LE(0x40, 1024 + 0x60);
  bytes.writeUInt32LE(log, 1024 + 0x18);
  fs.writeSync(disk.fd, bytes, 0, bytes.length, 0);
  disk.used = true;
}

test("invalid sizes leave no file behind", async (t) => {
  const file = tempDisk(t);
  for (const size of ["", "0", "1K", "1.2.3G", "-8M", "999999999T"]) {
    await assert.rejects(openDisk(file, size), /invalid --disk-size/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  }
});

test("a disk on a card that cannot leave empty space out", async (t) => {
  const said = [], say = text => said.push(text), step = 1 << 20;
  const card = { say, step, stat: fd => ({ blocks: fs.fstatSync(fd).size / 512 }) };
  const file = tempDisk(t), disk = await openDisk(file, "4M", { ...card, room: () => 5 << 20 });
  disk.close();
  assert.deepEqual([disk.size, disk.whole, disk.fresh], [4 << 20, true, true]);
  assert.match(said[0], /takes all .* now/);
  const full = tempDisk(t);
  await assert.rejects(openDisk(full, "4M", { ...card, room: () => 3 << 20 }), /smaller/);
  assert.deepEqual(fs.readdirSync(path.dirname(full)), []);
  // An ordinary folder says nothing, however large the disk is. Windows takes the room.
  const usual = tempDisk(t), sparse = await openDisk(usual, "20G", { say: process.platform === "win32" ? say : assert.fail });
  assert.equal(fs.fstatSync(sparse.fd).size, sparse.size);
  if (process.platform !== "win32") assert.ok(!sparse.whole);
  fs.writeSync(sparse.fd, "x", 1 << 30);
  sparse.used = true;
  sparse.close();
  await assert.rejects(openDisk(usual, "20G"), /ext4/);
  assert.equal(process.listenerCount("SIGHUP"), 0);
});

test("only a newly created file can be formatted", async (t) => {
  const file = tempDisk(t), disk = await openDisk(file, "1.5MiB");
  assert.equal(disk.fresh, true);
  assert.equal(disk.size, 1572864);
  assert.equal(fs.fstatSync(disk.fd).size, disk.size);
  fs.writeSync(disk.fd, "somebody's data", 1 << 20);
  disk.used = true;
  disk.close();
  await assert.rejects(openDisk(file, "20G"), /ext4/);
});

test("a new disk that was never formatted is not in the way later", async (t) => {
  const file = tempDisk(t), folder = path.dirname(file), left = await openDisk(file, "8M");
  left.close();
  left.close();
  assert.deepEqual(fs.readdirSync(folder), []);
  // After a crash the file stays, and holds nothing.
  if (process.platform !== "win32") {
    fs.closeSync(fs.openSync(file, "w"));
    fs.truncateSync(file, 4 << 20);
    await assert.rejects(openDisk(file, "8M", { readOnly: true }), /not a recognized ext4 image/);
    const again = await openDisk(file, "8M");
    assert.deepEqual([again.fresh, again.size], [true, 4 << 20]);
    again.close();
    assert.equal(fs.existsSync(file), false);
  }
  // Only zeros, but somebody wrote them: perhaps a disk with partitions.
  fs.writeFileSync(file, Buffer.alloc(2 << 20));
  await assert.rejects(openDisk(file, "8M"), /not a recognized ext4 image/);
  assert.ok(fs.existsSync(file));
});

test("whoever starts at the same time never gets, formats or removes another's disk", { timeout: 60000 }, async t => {
  for (let round = 0; round < 25; round++) {
    const file = tempDisk(t), folder = path.dirname(file);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => openDisk(file, "8M")));
    const disks = results.flatMap(({ value }) => value ?? []);
    assert.equal(disks.length, 1, results.map(({ reason }) => reason?.message).join());
    for (const { reason } of results) if (reason) assert.equal(reason.code, "EBUSY", reason.stack);
    const [disk] = disks;
    assert.equal(fs.fstatSync(disk.fd).ino, fs.statSync(file).ino);
    assert.deepEqual(fs.readdirSync(folder), ["data.img"]);
    if (round % 2) {
      format(disk);
      disk.close();
      const next = await openDisk(file, "8M");
      assert.equal(next.fresh, false);
      next.close();
      assert.ok(fs.existsSync(file));
    } else {
      // It goes away just when others look at it.
      const [next] = await Promise.all([openDisk(file, "8M").catch(error => error), disk.close()]);
      if (next.code !== "EBUSY") { assert.equal(fs.fstatSync(next.fd).ino, fs.statSync(file).ino); next.close(); }
    }
  }
});

test("a start that is killed while it makes the disk leaves no smaller one", { skip: process.platform === "win32" }, async t => {
  const file = tempDisk(t), folder = path.dirname(file);
  const { signal } = spawnSync(process.execPath, ["--input-type=module", "-e", `import { openDisk } from ${JSON.stringify(new URL("../lib/disk.mjs", import.meta.url).href)};
    await openDisk(${JSON.stringify(file)}, "1G", { stat() { process.kill(process.pid, "SIGKILL"); } });`]);
  assert.equal(signal, "SIGKILL");
  assert.deepEqual(fs.readdirSync(folder), ["data.img.tinydock-new"]);
  const disk = await openDisk(file, "1G");
  assert.equal(disk.size, 1 << 30);
  assert.deepEqual(fs.readdirSync(folder), ["data.img"]);
  disk.close();
});

test("a file beside a new disk that is not an unfinished one stays", async t => {
  const file = tempDisk(t), other = file + ".tinydock-new";
  for (const data of [Buffer.alloc(8192, 42), Buffer.concat([Buffer.alloc(9 << 20), Buffer.from("x")])]) {
    fs.writeFileSync(other, data);
    await assert.rejects(openDisk(file, "8M"), /data\.img\.tinydock-new is in the way/);
    assert.ok(fs.readFileSync(other).equals(data));
    assert.equal(fs.existsSync(file), false);
  }
  fs.writeFileSync(other, Buffer.alloc(9 << 20)); // unfinished, on a card
  (await openDisk(file, "8M")).close();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test("a small disk is refused where its blocks are too small", async t => {
  const file = tempDisk(t), small = await openDisk(file, "8M");
  format(small, { log: 0 });
  small.close();
  await assert.rejects(openDisk(file, "8M", { virtio: false }), /blocks of 1 KiB.*without --disk-driver nbd/);
  const disk = await openDisk(file, "8M");
  assert.equal(disk.virtio, true);
  format(disk);
  disk.close();
  (await openDisk(file, "8M", { virtio: false })).close();
});

test("rejects unrelated files and directories without changing them", async (t) => {
  const file = tempDisk(t);
  await assert.rejects(openDisk(path.dirname(file), "20G"), /regular file/);
  for (const data of [Buffer.alloc(0), Buffer.alloc(8192, 42)]) {
    fs.writeFileSync(file, data);
    await assert.rejects(openDisk(file, "20G"), /ext4/);
    assert.deepEqual(fs.readFileSync(file), data);
  }
});

test("recognizes the ext4 header and preserves the existing size", async (t) => {
  const file = tempDisk(t);
  const data = Buffer.alloc(8193);
  data.writeUInt16LE(0xef53, 1024 + 0x38);
  fs.writeFileSync(file, data);
  await assert.rejects(openDisk(file, "20G"), /ext4/);
  data.writeUInt32LE(0x40, 1024 + 0x60);
  fs.writeFileSync(file, data);
  const disk = await openDisk(file, "20G");
  try {
    assert.equal(disk.fresh, false);
    assert.equal(disk.size, 8192);
    assert.deepEqual(fs.readFileSync(file), data);
  } finally {
    disk.close();
  }
});

test("a disk stays locked across hard links until released", async (t) => {
  const file = tempDisk(t);
  const disk = await openDisk(file, "8M");
  fs.linkSync(file, file + ".link");
  const alias = { path: file + ".link", fd: fs.openSync(file + ".link", "r+") };
  t.after(() => {
    disk.close();
    fs.closeSync(alias.fd);
  });
  await assert.rejects(lockDisk(alias), /already in use/);
  format(disk);
  disk.close();
  (await lockDisk(alias)).close();
});

test("disk requests stay within the advertised capacity", async (t) => {
  const disk = await openDisk(tempDisk(t), "8K");
  t.after(() => disk.close());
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

test("disk writes retry partial transfers and fail on zero progress", async (t) => {
  const disk = await openDisk(tempDisk(t), "8K");
  t.after(() => disk.close());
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
  await assert.rejects(openDisk(file, "8M", { readOnly: true }), /does not exist/);
  assert.equal(fs.existsSync(file), false);
  const data = Buffer.alloc(1 << 20, 7);
  data.writeUInt16LE(0xef53, 1024 + 0x38);
  data.writeUInt32LE(0x40, 1024 + 0x60);
  fs.writeFileSync(file, data);
  const open = async readOnly => {
    const disk = await openDisk(file, "8M", { readOnly });
    t.after(() => disk.close());
    return disk;
  };
  const [a, b, c] = await Promise.all([open(true), open(true), open(true)]);
  diskIO(a, "write", 512, 4, Buffer.from("mine"));
  diskIO(a, "flush");
  assert.equal(diskIO(a, "read", 512, 4).toString(), "mine");
  assert.ok(diskIO(b, "read", 0, data.length).equals(data));
  assert.ok(fs.readFileSync(file).equals(data));

  await assert.rejects(open(false), /already in use/);
  // The remaining users keep the lock, whichever leaves first.
  for (const disk of [a, b]) {
    disk.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await assert.rejects(open(false), /already in use/);
  }
  c.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await open(false);
  await assert.rejects(open(true), /already in use/);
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
