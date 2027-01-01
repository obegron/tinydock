import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fastPull, fetchLayer, keepRoom, removeOldImages, removeOldLayers, retry } from "../lib/fast-pull.mjs";

test("a download survives short network problems, but not a permanent one", async () => {
  let calls = 0;
  assert.equal(await retry(async () => { if (++calls < 3) throw new Error("reset"); return "ok"; }, undefined, 1), "ok");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error("down"); }, undefined, 1), /down/);
  assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw Object.assign(new Error("404"), { permanent: true }); }, undefined, 1), /404/);
  assert.equal(calls, 1);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 20);
  await assert.rejects(retry(async () => { throw new Error("down"); }, cancel.signal, 60000), { name: "AbortError" });
});

test("a name with a tag and a digest means the digest", async () => {
  for (const [name, tag] of [[`app:1@sha256:${"0".repeat(64)}`], ["app", `sha256:${"0".repeat(64)}`]]) await assert.rejects(fastPull({ fromImage: name, tag, emit() {} }), /by digest/);
});

test("a pull removes what a killed one has left behind, and nothing else", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-images-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  for (const name of ["images-abc123", "images-def456", "images-of-mine"]) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, "a.tar"), "");
  for (const name of ["images-abc123", "images-of-mine", "a.tar"]) fs.utimesSync(path.join(dir, name), old, old);
  await removeOldImages(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["a.tar", "images-def456", "images-of-mine"]);
});

test("the layer cache stays below its limit, without the layers used last", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-layers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = n => String(n).repeat(64), hours = n => new Date(Date.now() - n * 3600 * 1000);
  const add = (name, size, age) => { fs.writeFileSync(path.join(dir, name), Buffer.alloc(size)); fs.utimesSync(path.join(dir, name), hours(age), hours(age)); };
  for (const n of [1, 2, 3, 4]) {
    add(`${id(n)}.tar`, 90, 10 - n);
    add(`${id(n)}.split.gz`, 10, 20);
  }
  add("notes.txt", 500, 50);
  // A layer from the cache counts as used now.
  assert.equal(await fetchLayer({}, {}, `sha256:${id(1)}`, dir, () => {}), path.join(dir, `${id(1)}.tar`));
  const left = () => fs.readdirSync(dir).filter(name => name.endsWith(".tar")).map(name => Number(name[0])).sort();
  await removeOldLayers(dir, 400);
  assert.deepEqual(left(), [1, 2, 3, 4]);
  await removeOldLayers(dir, 250);
  assert.deepEqual(left(), [1, 4]);
  assert.equal(fs.existsSync(path.join(dir, `${id(2)}.split.gz`)), false, "its list goes too");
  await removeOldLayers(dir, 0);
  assert.deepEqual(left(), [1], "another tinydock can still read it");
  assert.ok(fs.existsSync(path.join(dir, "notes.txt")));
});

test("a layer that would fill this computer's disk stops before", async () => {
  const MiB = 2 ** 20, pass = async (free, blocks, chunks = 10) => {
    const room = keepRoom("/cache", 2 * MiB, async () => ({ bavail: free-- , blocks, bsize: MiB }));
    let size = 0;
    for (let i = 0; i < chunks; i++) room.write(Buffer.alloc(MiB));
    room.end();
    for await (const part of room) size += part.length;
    return size / MiB;
  };
  assert.equal(await pass(5000, 100000), 10);
  await assert.rejects(pass(1027, 100000), error => /does not fit: only 102\d MiB are free in \/cache/.test(error.message) && error.permanent);
  assert.equal(await pass(100, 1000), 10, "a small disk keeps a twentieth");
  await assert.rejects(pass(51, 1000), /does not fit/);
  // A file system that cannot say
  const unknown = keepRoom("/cache", MiB, async () => { throw new Error("ENOSYS"); });
  unknown.end(Buffer.alloc(3 * MiB));
  let size = 0;
  for await (const part of unknown) size += part.length;
  assert.equal(size, 3 * MiB);
});
