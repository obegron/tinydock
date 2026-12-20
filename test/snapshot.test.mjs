import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { digest, fileDigest, readManifest, verifiedFile } from "../tools/snapshot-format.mjs";

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-format-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("image hashing covers short final reads without including bytes from earlier files", t => {
  const file = path.join(temporaryDirectory(t), "image");
  const buffer = Buffer.alloc(8, 255);
  for (const data of ["12345678abcdefgh!", "12345678abcdefgh?", "12345678", "a", ""]) {
    fs.writeFileSync(file, data);
    assert.equal(fileDigest(file, buffer), digest(data));
  }
});

test("refuse incompatible or incomplete snapshots before boot", t => {
  const dir = temporaryDirectory(t);
  const version = { format: 2, node: process.version, emulator: "emulator", image: "image" };
  const manifest = { ...version, docker: false, stateHash: digest("state") };
  assert.throws(() => readManifest(dir, version), /ENOENT/);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(readManifest(dir, version), manifest);
  for (const key of Object.keys(version)) {
    assert.throws(() => readManifest(dir, { ...version, [key]: "other" }), /Incompatible snapshot/);
  }
});

test("legacy snapshots identify the explicit JSLinux fallback", async () => {
  const { checkCompatibility, emulator } = await import("../lib/snapshot/format.mjs");
  const manifest = { emulator: digest(JSON.stringify(emulator)) };
  assert.throws(() => checkCompatibility(manifest, { emulator: digest("bochs") }), /TINYDOCK_EMULATOR=jslinux/);
});

test("Bochs build mismatches explain how to restore a pinned snapshot", async () => {
  const { bochsAbi, checkCompatibility } = await import("../lib/snapshot/format.mjs");
  const saved = { abi: bochsAbi, emulator: digest("previous") };
  assert.throws(() => checkCompatibility(saved, { emulator: digest("current") }), /TINYDOCK_BOCHS_DIR/);
  assert.throws(() => checkCompatibility(saved, { image: digest("changed") }), /^Error: Incompatible snapshot: image differs$/);
});

test("reject altered snapshot state and compressed memory blocks", t => {
  const dir = temporaryDirectory(t);
  for (const name of ["state", "0"]) {
    const file = path.join(dir, name);
    const data = Buffer.from("sample");
    fs.writeFileSync(file, data);
    assert.deepEqual(verifiedFile(file, digest(data)), data);
    fs.appendFileSync(file, "!");
    assert.throws(() => verifiedFile(file, digest(data)), /checksum mismatch/);
  }
});

test("Bochs snapshot state is validated before restore", async () => {
  const { validateState } = await import("../lib/snapshot/codec.mjs");
  const heap = 64 << 20;
  const state = () => ({ engine: "bochs", size: heap, stack: 1 << 20, monotonic: 5568.1, next: 19,
    poll: { handle: 17, arg: 4096, callback: 138, resumeAgent: false },
    fds: [{ fd: 3, path: "/dev/null", flags: 32833, position: 0 },
      { fd: 4, path: "/pack/tdboot.img", flags: 32770, position: 512 }] });
  validateState(state(), heap);
  const bad = [
    s => { s.fds[1].path = "/etc/passwd"; },
    s => { s.fds[1].path = "/pack/../etc/passwd"; },
    s => { s.fds[0].fd = 1; },
    s => { s.stack = heap; },
    s => { s.poll.arg = heap; },
    s => { s.monotonic = -1; },
    s => { s.size = heap * 2; },
  ];
  for (const change of bad) {
    const s = state();
    change(s);
    assert.throws(() => validateState(s, heap), /Invalid snapshot/);
  }
});
