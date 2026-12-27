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
  for (const change of [{ exec: "false" }, { pull: "redis:7" }, { mem: 2048 }, { key: 2 }, { prepare: () => 1 }, { prepare: ["node", "a.js"] }, { files: [path.join(dist, "tinydock.cfg")] }]) {
    assert.notEqual(fixtureKey({ ...base, ...change }), key, JSON.stringify(change));
  }
  assert.notEqual(fixtureKey({ ...base, prepare: () => 1 }), fixtureKey({ ...base, prepare: () => 2 }));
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
  assert.equal(snapshotIn(dir), dir);
});
