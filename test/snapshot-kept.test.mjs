import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
  const s = snapshot(t), dist = image(t), first = await keepMemory(s.manifest, dist);
  assert.equal(first.data.index, undefined);
  assert.equal(await keepMemory(s.manifest, dist, { patience: 50 }), undefined, "one that has waited for long restores as usual");
  const meanwhile = keepMemory(s.manifest, dist);
  assert.ok((await restore(s, first)).equals(s.heap));
  const waited = await meanwhile;
  assert.ok(waited.data.index, "one that starts meanwhile waits for it");
  waited.release();
  // It does not read the snapshot's memory again.
  fs.writeFileSync(path.join(s.dir, "memory"), "gone");
  const second = await keepMemory(s.manifest, dist, { idle: 20 });
  assert.deepEqual([...second.data.index], [0, -1, 1, 2]);
  assert.ok((await restore(s, second, 2 * block)).equals(s.heap));
  assert.equal((await keepMemory(s.manifest, image(t))).data.index, undefined);
  // A changed image has to be checked again, also with the same size.
  const file = path.join(dist, "rootfs/files/0000000000000001"), { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, "2");
  assert.equal((await keepMemory(s.manifest, dist)).data.index, undefined);
  fs.writeFileSync(file, "1");
  fs.utimesSync(file, atime, mtime);
  first.release(); first.release(); second.release();
  await sleep(60);
  const later = await keepMemory(s.manifest, dist);
  assert.equal(later.data.index, undefined, "forgotten after the last VM");
  later.release();
});

test("nothing is kept of a snapshot with an error, or without room", linux, async t => {
  const s = snapshot(t), dist = image(t), file = path.join(s.dir, "memory"), bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
  const keep = await keepMemory(s.manifest, dist);
  await assert.rejects(restore(s, keep));
  assert.equal(keep.data.done, undefined);
  keep.release();
  const again = await keepMemory(s.manifest, dist);
  assert.equal(again.data.index, undefined);
  again.release();
  assert.equal(await keepMemory(s.manifest, dist, { free: s.manifest.heap }), undefined);
});

// Another process of this user: tells what it got, fills it if told to, and stays until it is killed.
async function other(t, s, dist, fill) {
  const code = `import { keepMemory } from ${JSON.stringify(new URL("../lib/snapshot/kept.mjs", import.meta.url).href)};
    import { decode } from ${JSON.stringify(new URL("../lib/snapshot/codec.mjs", import.meta.url).href)};
    const manifest = ${JSON.stringify(s.manifest)};
    const keep = await keepMemory(manifest, ${JSON.stringify(dist)});
    process.send({ index: keep?.data.index && [...keep.data.index] });
    process.on("message", async () => {
      await decode(${JSON.stringify(s.dir)}, manifest, n => Buffer.alloc(n), undefined, { keep: keep.data });
      keep.filled(keep.data.done);
      process.send("filled");
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  const [got] = await once(child, "message");
  child.fill = async () => { child.send("fill"); await once(child, "message"); };
  child.end = async () => { child.kill("SIGKILL"); await once(child, "exit"); };
  return Object.assign(child, got);
}

test("processes share one copy, which lives as long as one of them", linux, async t => {
  const s = snapshot(t), dist = image(t), links = () => fs.readdirSync(`/dev/shm/tinydock-${process.getuid()}`).filter(name => name.endsWith("." + a.pid) || name.endsWith("." + b?.pid));
  let b;
  const a = await other(t, s, dist);
  assert.equal(a.index, undefined);
  const waiting = keepMemory(s.manifest, dist, { idle: 0 });
  await sleep(60);
  await a.fill();
  const mine = await waiting;
  assert.deepEqual([...mine.data.index], [0, -1, 1, 2]);
  assert.throws(() => fs.writeSync(mine.data.fd, "x", 0), /EBADF/, "others can only read it");
  // The one that made it is gone, without a word.
  await a.end();
  fs.writeFileSync(path.join(s.dir, "memory"), "gone");
  b = await other(t, s, dist);
  assert.deepEqual(b.index, [0, -1, 1, 2]);
  assert.deepEqual(links(), [links().find(name => name.endsWith("." + b.pid))], "the link of the dead one is removed");
  assert.ok((await restore(s, mine)).equals(s.heap));
  mine.release();
  await sleep(30);
  await b.end();
  const later = await keepMemory(s.manifest, dist);
  assert.equal(later.data.index, undefined, "nobody has it any more");
  later.release();
});

test("one that looks just before another has filled it uses that memory, too", linux, async t => {
  const s = snapshot(t), dist = image(t), a = await other(t, s, dist);
  await a.fill();
  // Until it looks for the link of the one that fills, the finished memory was not there yet.
  const readdir = fs.readdirSync, lstat = fs.lstatSync;
  let early = true;
  t.mock.method(fs, "readdirSync", (...args) => readdir(...args).filter(name => !early || !name.endsWith("." + a.pid)));
  t.mock.method(fs, "lstatSync", (file, ...args) => { if (String(file).endsWith(".fill")) early = false; return lstat(file, ...args); });
  const mine = await keepMemory(s.manifest, dist);
  assert.deepEqual([...mine.data.index ?? []], [0, -1, 1, 2]);
  const names = readdir(`/dev/shm/tinydock-${process.getuid()}`), key = names.find(name => name.endsWith("." + a.pid)).split(".")[0];
  assert.deepEqual(names.filter(name => name.startsWith(key)).sort(), [`${key}.${a.pid}`, `${key}.${process.pid}`].sort(), "nobody has to wait for it");
  assert.ok((await restore(s, mine)).equals(s.heap));
  mine.release();
});

test("another process takes over when the one that fills it ends", linux, async t => {
  const s = snapshot(t), dist = image(t), a = await other(t, s, dist), waiting = keepMemory(s.manifest, dist);
  await sleep(60);
  await a.end();
  const mine = await waiting;
  assert.equal(mine.data.index, undefined);
  assert.ok((await restore(s, mine)).equals(s.heap));
  assert.deepEqual((await other(t, s, dist)).index, [0, -1, 1, 2]);
  mine.release();
});

test("a file that cannot be written does not stop the restore", linux, async t => {
  const s = snapshot(t), dist = image(t), fd = fs.openSync("/dev/full", "w"), keep = { data: { fd } };
  try {
    assert.ok((await restore(s, keep)).equals(s.heap));
    assert.equal(keep.data.done, undefined);
    assert.equal(keep.data.finished, true);
  } finally { fs.closeSync(fd); }
  // It is not tried again. This stays so, therefore the last test.
  const first = await keepMemory(s.manifest, dist);
  first.filled(undefined);
  first.release();
  assert.equal(await keepMemory(s.manifest, dist), undefined);
});
