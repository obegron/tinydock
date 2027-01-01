import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOCHS_FILES } from "../lib/dist.mjs";
import { fixture } from "tinydock";
import { fixtureKey } from "../lib/snapshot/fixture.mjs";
import { snapshotIn } from "../lib/snapshot/format.mjs";

// A stand-in VM image and emulator: only the files that identify them.
function environment(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-fixture-"));
  const write = file => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), file);
  };
  for (const file of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", "rootfs/files/1"]) write(file);
  for (const file of BOCHS_FILES) write("bochs/" + file);
  const before = process.env.TINYDOCK_BOCHS_DIR;
  process.env.TINYDOCK_BOCHS_DIR = path.join(dir, "bochs");
  t.after(() => {
    if (before === undefined) delete process.env.TINYDOCK_BOCHS_DIR;
    else process.env.TINYDOCK_BOCHS_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("a fixture is rebuilt when something that shapes it changes", t => {
  const dist = environment(t);
  const base = { dist, docker: true, pull: "redis", exec: "true" };
  const key = fixtureKey(base);
  assert.match(key, /^[a-f0-9]{16}$/);
  assert.equal(fixtureKey({ exec: "true", pull: "redis", docker: true, dist, mem: undefined }), key);
  assert.equal(fixtureKey({ ...base, log() {}, onSetupOutput() {}, signal: AbortSignal.timeout(1000) }), key);
  for (const change of [{ exec: "false" }, { pull: "redis:7" }, { mem: 2048 }, { key: 2 }, { prepare: () => 1 }, { prepare: ["node", "a.js"] }, { prepare: ["node,a.js"] }, { files: [path.join(dist, "tinydock.cfg")] }]) {
    assert.notEqual(fixtureKey({ ...base, ...change }), key, JSON.stringify(change));
  }
  assert.notEqual(fixtureKey({ ...base, prepare: () => 1 }), fixtureKey({ ...base, prepare: () => 2 }));
  assert.notEqual(fixtureKey({ ...base, prepare: ["node", "a,b"] }), fixtureKey({ ...base, prepare: ["node", "a", "b"] }));
  fs.appendFileSync(path.join(dist, "rootfs/files/1"), "new");
  const newImage = fixtureKey(base);
  assert.notEqual(newImage, key);
  fs.appendFileSync(path.join(dist, "bochs", BOCHS_FILES[0]), "new");
  assert.notEqual(fixtureKey(base), newImage);
});

test("an existing build is used without the lock", async t => {
  const dist = environment(t), options = { dist, exec: "true", log: assert.fail };
  const root = path.join(dist, "fixture"), snapshot = path.join(root, fixtureKey(options));
  fs.mkdirSync(snapshot, { recursive: true });
  fs.writeFileSync(path.join(snapshot, "manifest.json"), "{}");
  assert.equal(await fixture(root, options).ready(), snapshot);
  assert.deepEqual(fs.readdirSync(root), [path.basename(snapshot)]);
});

test("the folder of a fixture stands for the snapshot in it", t => {
  const dir = path.join(environment(t), "fixture"), one = path.join(dir, "0123456789abcdef"), two = path.join(dir, "0123456789abcdee");
  fs.mkdirSync(one, { recursive: true });
  assert.equal(snapshotIn(dir), dir);
  fs.writeFileSync(path.join(one, "manifest.json"), "{}");
  assert.equal(snapshotIn(dir), one);
  assert.equal(snapshotIn(one), one);
  fs.mkdirSync(two);
  fs.writeFileSync(path.join(two, "manifest.json"), "{}");
  assert.equal(snapshotIn(dir), two, "the one that was built last");
  fs.utimesSync(path.join(two, "manifest.json"), 1, 1);
  assert.equal(snapshotIn(dir), one);
});

test("a new build leaves one that is in use, and begins with nothing of an older one", async t => {
  const dist = environment(t), root = path.join(dist, "fixture"), disk = path.join(dist, "data.img"), theirs = disk, disks = [], places = [];
  const vms = {
    async save(dir, { exec, disk }) {
      disks.push(fs.existsSync(disk));
      places.push(disk);
      // Another job makes the disk of that name meanwhile.
      if (exec === "second") fs.writeFileSync(theirs, "of another job");
      fs.writeFileSync(disk, exec);
      if (exec === "killed") { fs.mkdirSync(dir + ".partial-abc"); throw new Error("no time to clean up"); }
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "manifest.json"), "{}");
    },
    async restore(dir) { assert.ok(fs.existsSync(path.join(dir, "manifest.json"))); return dir; },
  };
  const of = exec => fixture(root, { dist, exec, disk, log() {} }, vms), builds = () => fs.readdirSync(root).filter(name => /^[a-f0-9]{16}/.test(name)).length;
  const first = of("first"), dir = await first.restore();
  await assert.rejects(of("killed").ready(), /no time/);
  assert.equal(builds(), 2, "with what the killed one has left");
  const second = of("second"), other = await second.restore();
  assert.equal(fs.readFileSync(disk, "utf8"), "of another job");
  fs.rmSync(disk);
  assert.notEqual(other, dir);
  assert.equal(builds(), 2);
  assert.equal(await first.restore(), dir, "a test run that goes on with the older recipe");
  // Nobody has used it for long.
  fs.utimesSync(dir, 1, 1);
  await of("third").ready();
  assert.equal(fs.existsSync(dir), false);
  assert.equal(await first.restore(), dir, "it is built again when it is missing");
  assert.ok(disks.every(there => !there), "each build has a new disk");
  assert.ok(!places.includes(disk) && !fs.existsSync(places[0]));

  fs.writeFileSync(disk, "of the user");
  await of("fourth").ready();
  assert.equal(places.at(-1), disk);
  assert.ok(fs.existsSync(disk));
});

test("a build removes only its own disks, also when the user's are in the same folder", async t => {
  const dist = environment(t), root = path.join(dist, "fixture"), seen = [];
  const vms = { async save(dir, { disk }) { seen.push(disk); fs.writeFileSync(disk, "x"); throw new Error("setup failed"); } };
  const build = disk => fixture(root, { dist, disk, log() {} }, vms).ready();
  fs.mkdirSync(path.join(root, ".tinydock-build-abcdef"), { recursive: true }); // of one that was killed
  for (const name of ["disk.img", "disk.img.backup"]) fs.writeFileSync(path.join(root, name), "of the user");
  await assert.rejects(build(path.join(root, "disk.img")), /setup failed/);
  assert.equal(seen[0], path.join(root, "disk.img"));
  await assert.rejects(build(path.join(root, "new.img")), /setup failed/);
  assert.equal(path.dirname(path.dirname(seen[1])), root);
  assert.deepEqual(fs.readdirSync(root).sort(), [".gitignore", "disk.img", "disk.img.backup", "lock"]);
  const reserved = path.join(root, ".tinydock-build-abcdef", "mine.img");
  fs.mkdirSync(path.dirname(reserved));
  fs.writeFileSync(reserved, "of the user");
  await assert.rejects(build(reserved), /Keep it elsewhere/);
  assert.ok(fs.existsSync(reserved));
});

test("a build stays while a long test uses it", async t => {
  const dist = environment(t), root = path.join(dist, "fixture"), started = Promise.withResolvers(), end = Promise.withResolvers(), closed = Promise.withResolvers();
  const vms = {
    async save(dir) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "manifest.json"), "{}"); },
    async restore(dir) { started.resolve(dir); await end.promise; return { dir, closed: closed.promise }; },
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const of = exec => fixture(root, { dist, exec, log() {} }, vms), long = of("long").restore(), dir = await started.promise;
  const hours = () => { fs.utimesSync(dir, 1, 1); t.mock.timers.tick(700000); };
  hours();
  await of("other").ready();
  assert.ok(fs.existsSync(dir));
  end.resolve();
  const vm = await long;
  hours();
  await of("third").ready();
  assert.ok(fs.existsSync(dir), "the VM runs");
  closed.resolve();
  await vm.closed;
  await new Promise(resolve => setImmediate(resolve));
  hours();
  await of("fourth").ready();
  assert.equal(fs.existsSync(dir), false);
});
