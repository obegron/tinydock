import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forget, keepMemory, memoryOf, sleeping, takeMemory, whyBoot } from "../lib/cluster/sleep.mjs";

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-sleep-"));
  const disks = [1, 2].map(n => {
    const file = path.join(dir, `vm${n}.img`);
    fs.writeFileSync(file, Buffer.alloc(8192, n));
    return { path: file, fd: fs.openSync(file, "r+") };
  });
  t.after(() => {
    for (const { fd } of disks) fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const booted = Date.now();
  const save = () => keepMemory(dir, { key: "a", disks, booted }, async partial => {
    for (const n of [1, 2]) fs.writeFileSync(memoryOf(partial, n), `memory ${n}`);
    // The VMs write until they are saved.
    fs.writeSync(disks[0].fd, "last words", 4096);
  });
  return { dir, disks, booted, save };
}

test("a cluster wakes up once, and boots when it is interrupted", async t => {
  const { dir, disks, booted, save } = setup(t);
  assert.equal(whyBoot(dir, { key: "a", disks }), undefined);
  await save();
  assert.equal(whyBoot(dir, { key: "a", disks }), null);
  const taken = takeMemory(dir);
  assert.equal(taken.booted, booted);
  assert.equal(fs.readFileSync(memoryOf(taken.dir, 2), "utf8"), "memory 2");
  assert.equal(whyBoot(dir, { key: "a", disks }), undefined);
  forget(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["vm1.img", "vm2.img"]);
});

test("memory that does not fit the disks or the program is not used", async t => {
  const { dir, disks, booted, save } = setup(t);
  await save();
  assert.match(whyBoot(dir, { key: "b", disks }), /changed/);
  assert.match(whyBoot(dir, { key: "a", disks: disks.slice(1) }), /number of VMs/);
  assert.match(whyBoot(dir, { key: "a", disks: [...disks].reverse() }), /disks have changed/);
  assert.match(whyBoot(dir, { key: "a", disks, k3s: true, now: booted + 200 * 86400000 }), /certificates/);
  assert.match(whyBoot(dir, { key: "a", disks, k3s: true, now: booted - 86400000 }), /certificates/);
  // Docker's certificates last ten years.
  assert.equal(whyBoot(dir, { key: "a", disks, now: booted + 200 * 86400000 }), null);
  // Another version of tinydock mounts the disk, and keeps the file's time.
  const { atime, mtime } = fs.fstatSync(disks[1].fd);
  fs.writeSync(disks[1].fd, "x", 1024 + 0x34);
  fs.futimesSync(disks[1].fd, atime, mtime);
  assert.match(whyBoot(dir, { key: "a", disks }), /disks have changed/);
  fs.writeFileSync(path.join(dir, "asleep", "cluster.json"), "{");
  assert.match(whyBoot(dir, { key: "a", disks }), /damaged/);
});

test("a save that fails leaves nothing behind", async t => {
  const { dir, disks, booted, save } = setup(t);
  await save();
  await assert.rejects(keepMemory(dir, { key: "a", disks, booted }, async () => { throw new Error("no space"); }), /no space/);
  assert.equal(whyBoot(dir, { key: "a", disks }), undefined);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["vm1.img", "vm2.img"]);
});

test("a copy finds the settings of a sleeping cluster, and leaves it asleep", async t => {
  const { dir, disks, booted } = setup(t);
  assert.equal(sleeping(dir), undefined);
  const key = JSON.stringify({ mem: 1536, shareDir: "/work" });
  await keepMemory(dir, { key, disks, booted }, async partial => {
    for (const n of [1, 2]) fs.writeFileSync(memoryOf(partial, n), `memory ${n}`);
  });
  assert.deepEqual(sleeping(dir), { dir: path.join(dir, "asleep"), nodes: 2, mem: 1536, shareDir: "/work" });
  assert.equal(whyBoot(dir, { key, disks }), null);
  fs.writeFileSync(path.join(dir, "asleep", "cluster.json"), "{");
  assert.throws(() => sleeping(dir), /damaged/);
});
