import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AutoForward } from "../lib/autoforward.mjs";
import { DiskUndo, SavedMemory } from "../lib/checkpoint.mjs";
import { commitReset, DiskReset, forgetRecords, newRecord, resetIsOpen } from "../lib/disk-reset.mjs";
import { openDisk } from "../lib/disk.mjs";
import { checkpoints } from "../lib/checkpoints.mjs";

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

test("a second checkpoint of memory keeps only what is different, and both go back", () => {
  const heap = new Uint8Array(20 * page + 50).fill(1);
  const first = new SavedMemory(heap), one = heap.slice();
  heap[3 * page] = 2; heap.fill(0, 7 * page, 8 * page);
  const second = new SavedMemory(heap, [first]), two = heap.slice();
  assert.equal(second.bytes, page);
  heap.fill(9);
  for (const [saved, was] of [[first, one], [second, two], [first, one]]) { saved.restore(heap); assert.ok(Buffer.from(heap.buffer).equals(was)); }
  // A last page that was not whole, in a heap that has grown since.
  const grown = new Uint8Array(22 * page).fill(5);
  second.restore(grown);
  assert.ok(Buffer.from(grown.buffer, 0, two.length).equals(two));
  assert.ok(grown.subarray(two.length).every(byte => byte === 0));
});

// A disk with its state at a checkpoint, and another one since. What is different: blocks 0, 2 and 4, and the end.
const size = 6 * page + 4096;
async function changedDisk(t, name = "a.img") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-undo-")), file = path.join(dir, name), before = Buffer.alloc(size);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < size; i++) before[i] = i % 251;
  before.writeUInt16LE(0xef53, 1024 + 0x38); before.writeUInt32LE(0x40, 1024 + 0x60); before.writeUInt32LE(2, 1024 + 0x18);
  const after = Buffer.from(before), places = [[2 * page, page], [0, page], [4 * page, page], [6 * page, 4096]];
  for (const [offset, length] of [[100, 600], [2 * page - 5, 10], [4 * page, page], [size - 4, 4]]) after.fill(255, offset, offset + length);
  after.copy(before, page, page, 2 * page); // the write before block 2 began there
  fs.writeFileSync(file, after);
  const blocks = () => places.map(([offset, length]) => before.subarray(offset, offset + length));
  return { dir, file, before, after, places, blocks, now: () => fs.readFileSync(file), names: () => fs.readdirSync(dir).map(one => one.replace(/-[a-f0-9]{8}-.*/, "-ID")).sort() };
}
const isSame = (one, other, message) => assert.ok(one.equals(other), message);
// Lets one of the next calls fail. Returns how many there were.
function failing(t, name, number, run, error = Object.assign(new Error("I/O error"), { code: "EIO" })) {
  const real = fs[name];
  let calls = 0;
  const mock = t.mock.method(fs, name, (...args) => { if (++calls === number) throw error; return real(...args); });
  try { run(); } finally { mock.mock.restore(); }
  return calls;
}

test("a reset that ends halfway is finished at the next start", async t => {
  // It fails at each of its writes and each time it waits for the disk.
  for (const what of ["writeSync", "fsyncSync"]) for (let fail = 1, done = false; !done; fail++) {
    const { file, before, blocks, places, now, names } = await changedDisk(t), disk = await openDisk(file), reset = DiskReset.prepare(disk, places, blocks());
    assert.deepEqual(names(), ["a.img", "a.img.tinydock-reset-ID"]);
    reset.mark();
    if (failing(t, what, fail, () => { try { reset.apply(); done = true; } catch (error) { assert.equal(error.code, "EIO"); } }) < fail) assert.ok(done);
    const whole = !resetIsOpen(disk); // also when only the last wait for the disk fails
    assert.ok(whole || !done);
    disk.close();
    if (!whole) await assert.rejects(openDisk(file, undefined, { readOnly: true }), /halfway back/);
    const said = [];
    (await openDisk(file, undefined, { say: text => said.push(text) })).close();
    assert.match(said.join(), whole ? /^$/ : /is back at its checkpoint/);
    isSame(now(), before, `${what} ${fail}`);
    assert.deepEqual(names(), ["a.img"]);
  }
});

test("a reset that cannot begin leaves the disk as it is", async t => {
  const { file, after, blocks, places, now, names } = await changedDisk(t), disk = await openDisk(file);
  assert.throws(() => DiskReset.prepare(disk, places, (function* () { yield blocks()[0]; throw new Error("no space left"); })()), /no space/);
  assert.deepEqual(names(), ["a.img"]);
  // The folder is the second that it waits for.
  if (process.platform !== "win32") failing(t, "fsyncSync", 2, () => assert.throws(() => DiskReset.prepare(disk, places, blocks()), { code: "EIO" }));
  assert.deepEqual(names(), ["a.img"]);
  const reset = DiskReset.prepare(disk, places, blocks());
  reset.mark();
  assert.ok(!now().equals(after));
  reset.cancel();
  isSame(now(), after);
  assert.deepEqual(names(), ["a.img"]);
  // Killed before the mark was there
  DiskReset.prepare(disk, places, blocks());
  disk.close();
  (await openDisk(file)).close();
  isSame(now(), after);
  assert.deepEqual(names(), ["a.img"]);
});

test("an interrupted reset belongs to the disk, whatever its name is", async t => {
  const halfway = async name => {
    const one = await changedDisk(t, name), disk = await openDisk(one.file), reset = DiskReset.prepare(disk, one.places, one.blocks());
    one.backup = path.join(one.dir, "backup.img");
    fs.copyFileSync(one.file, one.backup);
    reset.mark();
    failing(t, "writeSync", 3, () => assert.throws(() => reset.apply(), { code: "EIO" }));
    reset.close(); // as when the process ends. Windows renames no folder with an open file.
    disk.close();
    return one;
  };
  // Another name of the same file, in another folder
  const linked = await halfway(), elsewhere = path.join(linked.dir, "x"), alias = path.join(elsewhere, "b.img");
  fs.mkdirSync(elsewhere);
  fs.linkSync(linked.file, alias);
  const disk = await openDisk(alias);
  isSame(linked.now(), linked.before);
  fs.writeSync(disk.fd, "newer", 2 * page);
  disk.close();
  (await openDisk(linked.file)).close();
  assert.equal(linked.now().toString("latin1", 2 * page, 2 * page + 5), "newer");

  // A backup from before takes its place, and the old one gets another name.
  const restored = await halfway(), old = path.join(restored.dir, "old.img");
  fs.renameSync(restored.file, old);
  fs.renameSync(restored.backup, restored.file);
  (await openDisk(restored.file)).close();
  isSame(restored.now(), restored.after);
  (await openDisk(old)).close();
  isSame(fs.readFileSync(old), restored.before);

  // A copy of both files, and the folder with another name
  const copied = await halfway(), copy = path.join(copied.dir, "copy.img");
  fs.copyFileSync(copied.file, copy);
  const moved = copied.dir + "-moved";
  fs.renameSync(copied.dir, moved);
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  for (const name of ["copy.img", "a.img"]) {
    (await openDisk(path.join(moved, name))).close();
    isSame(fs.readFileSync(path.join(moved, name)), copied.before, name);
  }

  // A name that is too long for the mark
  const long = await halfway("l".repeat(200));
  (await openDisk(long.file)).close();
  isSame(long.now(), long.before);

  const lost = await halfway();
  for (const name of fs.readdirSync(lost.dir)) if (/reset/.test(name)) fs.rmSync(path.join(lost.dir, name));
  await assert.rejects(openDisk(lost.file), /halfway back to a checkpoint, and the rest is in .* missing/);
});

test("the disks of a cluster go back together or not at all", async t => {
  for (const decided of [false, true]) {
    const all = [await changedDisk(t), await changedDisk(t)], record = newRecord(all[0].dir);
    const disks = await Promise.all(all.map(({ file }) => openDisk(file))), resets = disks.map((disk, i) => DiskReset.prepare(disk, all[i].places, all[i].blocks(), record));
    resets[0].mark();
    if (decided) {
      resets[1].mark();
      commitReset(record);
      resets[0].apply(); // and then the computer is switched off
    }
    for (const disk of disks) disk.close();
    const said = [];
    for (const { file } of all) (await openDisk(file, undefined, { say: text => said.push(text) })).close();
    for (const { now, before, after } of all) isSame(now(), decided ? before : after);
    assert.match(said.join(), decided ? /^\S+ is back at its checkpoint/ : /^\S+ is as it was before a reset/);
    assert.equal(fs.existsSync(record), decided);
    const own = path.join(all[0].dir, ".tinydock-reset-notes");
    fs.writeFileSync(own, "of the user");
    forgetRecords(all[0].dir);
    assert.deepEqual(all[0].names(), [".tinydock-reset-notes", "a.img"]);
  }
});

test("several checkpoints of a disk, from each to each", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-undo-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const disk = Buffer.alloc(8 * page), logs = new Map(), states = new Map();
  const write = (offset, bytes, except) => { for (const log of logs.values()) if (log !== except) log.before(offset, bytes.length); bytes.copy(disk, offset); };
  let random = 7;
  const next = n => (random = random * 48271 % 2147483647) % n;
  for (let step = 0; step < 400; step++) {
    const name = "abc"[next(3)];
    if (step % 9 === 0) {
      logs.get(name)?.close();
      const undo = new DiskUndo({ size: disk.length, open: () => fs.openSync(path.join(dir, "undo" + step), "wx+"),
        read: (bytes, offset) => disk.copy(bytes, 0, offset), write: (bytes, offset) => write(offset, bytes, undo) });
      logs.set(name, undo); states.set(name, Buffer.from(disk));
    } else if (step % 5 === 0 && logs.has(name)) { logs.get(name).restore(); assert.ok(disk.equals(states.get(name)), `${step} ${name}`); }
    else { const length = 1 + next(page); write(next(disk.length - length), Buffer.alloc(length, next(256))); }
  }
  for (const log of logs.values()) log.close();
});

// A VM that only records what it is asked to do.
function fakes() {
  const did = [], ids = []; // the VM knows its checkpoints by ids
  const vm = { jobs: new Map(), run: async script => { did.push(/netstat/.test(script) ? "check connections" : "update guest"); return { rc: 0, output: "" }; },
    checkpoint: async (id, undo) => { ids.push(id); did.push("checkpoint" + (undo ? " with disk" : "")); return { bytes: 5 }; },
    forget: async id => { did.push("forget " + ids.indexOf(id)); },
    revert: async id => { did.push("revert " + ids.indexOf(id)); return { changed: 3 }; } };
  const relay = { closeConnections: async () => { did.push("close ports"); return async () => { did.push("open ports"); }; },
    forgetIP: () => did.push("forget address"), waitForIP: async () => { did.push("wait for address"); } };
  return { did, vm, relay, ip: "10.0.2.15", forwards: () => ({ rewatch: async () => { did.push("update ports"); } }) };
}

test("a checkpoint has no open connections, and a reset updates the VM", async () => {
  const { did, ...options } = fakes();
  const { checkpoint, reset } = checkpoints(options);
  await assert.rejects(reset(), /no checkpoint yet/);
  assert.equal((await checkpoint()).bytes, 5);
  assert.deepEqual(did.splice(0), ["close ports", "check connections", "checkpoint", "open ports", "update ports"]);
  assert.equal((await reset()).changed, 3);
  assert.deepEqual(did.splice(0), ["forget address", "revert 0", "update guest", "wait for address", "update ports"]);
  // The ports open again when a checkpoint fails.
  options.vm.checkpoint = async () => { throw new Error("busy"); };
  await assert.rejects(checkpoint(), /busy/);
  assert.deepEqual(did.slice(-2), ["open ports", "update ports"]);
  // The earlier checkpoint is still there. After a failed reset nobody knows the state.
  await reset();
  options.vm.revert = async () => { throw new Error("broken"); };
  await assert.rejects(reset(), /broken/);
  await assert.rejects(reset(), /Start the VM again/);
});

test("checkpoints with names", async () => {
  const { did, ...options } = fakes(), steps = checkpoints(options);
  const names = async () => (await steps.list()).checkpoints.map(({ name, current }) => name + (current ? "*" : "")).join(" ");
  await steps.checkpoint({ name: "clean" });
  assert.equal((await steps.checkpoint({ name: "run1" })).checkpoint, "run1");
  await assert.rejects(steps.checkpoint({ name: "../x" }), /letters, digits/);
  assert.equal(await names(), "clean run1*");
  await steps.reset({ name: "clean" });
  assert.equal(await names(), "clean* run1");
  await steps.reset();
  assert.deepEqual(did.filter(one => one.startsWith("revert")), ["revert 0", "revert 0"]);
  await assert.rejects(steps.reset({ name: "other" }), /no checkpoint named other. There is: clean, run1/);
  await steps.reset(); // a wrong name breaks nothing
  await steps.list({ drop: "clean" });
  assert.ok(did.includes("forget 0"));
  assert.equal(await names(), "run1*");
});

test("the VMs of a cluster are saved and go back together", async () => {
  const did = [], wait = ms => new Promise(resolve => setTimeout(resolve, ms)), ids = [];
  const machine = number => ({ number, ip: `10.0.2.${14 + number}`, vm: { jobs: new Map(), run: async () => ({ rc: 0, output: "" }),
    checkpoint: async (id, undo, { hold }) => { await wait(number * 5); if (!ids.includes(id)) ids.push(id); if (machine.fails === number) throw new Error("busy"); did.push(`save ${number}${hold ? " and stand still" : ""}`); return { bytes: number }; },
    release: async () => { did.push("go on"); }, forget: async id => { did.push(`forget ${ids.indexOf(id)}`); },
    leave: async () => { await wait(number * 5); did.push(`leave ${number}`); }, revert: async id => { await wait(number * 5); did.push(`revert ${number} to ${ids.indexOf(id)}`); return { changed: 1 }; } } });
  const all = [machine(1), machine(2)], relay = { closeConnections: async () => async () => {}, forgetIP() {}, waitForIP: async () => {}, afterReset: async target => { did.push(target); } };
  const steps = checkpoints({ relay, members: () => all, target: "everyone", after: () => did.push("after") });
  assert.equal((await steps.checkpoint("clean")).bytes, 3);
  assert.deepEqual(did.splice(0), ["save 1 and stand still", "save 2 and stand still", "go on", "go on"]);
  assert.equal((await steps.reset()).changed, 2);
  assert.deepEqual(did.splice(0), ["leave 1", "leave 2", "revert 1 to 0", "revert 2 to 0", "everyone", "after"]);
  // When one fails, all go on, and the old one with this name is still whole.
  machine.fails = 2;
  await assert.rejects(steps.checkpoint("clean"), /VM 2: busy/);
  assert.deepEqual(did.splice(0), ["save 1 and stand still", "forget 1", "forget 1", "go on", "go on"]);
  await steps.reset("clean");
  assert.deepEqual(did.splice(0).slice(2, 4), ["revert 1 to 0", "revert 2 to 0"]);
  // Another VM was not there at the checkpoint.
  all.push(machine(3));
  await assert.rejects(steps.reset("clean"), /other VMs now than at the checkpoint clean/);
  assert.deepEqual((await steps.list()).checkpoints, []);
  all.pop();
  await steps.reset("clean"); // and it can be shut down again
  all[1] = { ...all[1], vm: { ...all[1].vm, paused: true } };
  await assert.rejects(steps.checkpoint(), /VMs are paused/);
});

test("a reset that finds no room for its notes ends nothing", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-undo-")), did = [], records = () => fs.readdirSync(dir).length;
  t.after(() => fs.rmSync(dir, { recursive: true }));
  let full = true, stuck = false, broken = false;
  const machine = number => ({ number, ip: "10.0.2.15", disk: { path: path.join(dir, `vm${number}.img`) }, vm: { jobs: new Map(), run: async () => ({ rc: 0, output: "" }),
    checkpoint: async () => ({ bytes: 1 }), release: async () => {}, forget: async () => {}, leave: async () => did.push(`leave ${number}`),
    prepareReset: async (id, record) => { assert.equal(path.dirname(record), dir); did.push(`prepare ${number}`); if (full && number === 2) throw new Error("no space left"); },
    cancelReset: async () => { did.push(`cancel ${number}`); if (stuck) throw new Error("I/O error"); }, fail: async () => { did.push(`end ${number}`); },
    revert: async () => { did.push(`revert ${number} with ${records()} record`); if (broken && number === 2) throw new Error("I/O error"); return { changed: 1 }; } } });
  const all = [machine(1), machine(2)], steps = checkpoints({ members: () => all });
  await steps.checkpoint();
  await assert.rejects(steps.reset(), /did not begin, and the VMs run on as before: VM 2: no space left/);
  assert.deepEqual(did.splice(0), ["prepare 1", "prepare 2", "cancel 1", "cancel 2"]);
  full = false;
  await steps.reset();
  assert.deepEqual(did.splice(0), ["prepare 1", "prepare 2", "leave 1", "leave 2", "revert 1 with 1 record", "revert 2 with 1 record"]);
  assert.equal(records(), 0);
  // The next start finds the record and finishes VM 2.
  broken = true;
  await assert.rejects(steps.reset(), /ends the cluster: VM 2: I\/O error/);
  assert.deepEqual([did.splice(-2), records()], [["end 1", "end 2"], 1]);
  await assert.rejects(steps.reset(), /Start the cluster again/);

  full = stuck = true;
  const other = checkpoints({ members: () => all });
  await other.checkpoint();
  await assert.rejects(other.reset(), /ends the cluster: VM 1: I\/O error/);
  assert.deepEqual(did.slice(-2), ["end 1", "end 2"]);
});

test("after a reset, ports of new containers open at once", async t => {
  const streams = new Set(), forwarded = [];
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith("/events")) return res.end("[]");
    res.writeHead(200).flushHeaders();
    streams.add(res);
    res.on("close", () => streams.delete(res));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const forwards = new AutoForward({ relay: {}, vmIp: "10.0.2.15", upstreamPort: server.address().port });
  forwards.add = async id => { forwarded.push(id); };
  await forwards.start();
  t.after(() => forwards.stop());
  for (let round = 1; round <= 3; round++) {
    const begin = performance.now();
    await forwards.rewatch();
    assert.ok(performance.now() - begin < 900);
    while (streams.size > 1) await new Promise(resolve => setTimeout(resolve, 5));
    for (const stream of streams) stream.write(JSON.stringify({ id: "new" + round, Action: "start" }) + "\n");
    while (forwarded.length < round) await new Promise(resolve => setTimeout(resolve, 5));
  }
  // Old streams do not come back.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(streams.size, 1);
  assert.deepEqual(forwarded, ["new1", "new2", "new3"]);
});
