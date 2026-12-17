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
