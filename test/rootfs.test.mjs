import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rootFiles } from "../lib/rootfs.mjs";

test("a VM reads its system files from the host, and only those", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-rootfs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "files"));
  const name = "00000000000000af", base = "http://tinydock.local/dist/rootfs", url = `${base}/files/${name}`;
  fs.writeFileSync(path.join(dir, "files", name), "hello world");
  fs.writeFileSync(path.join(dir, "files", "notes.txt"), "secret");
  const read = rootFiles(dir, base), target = Buffer.alloc(5);
  assert.equal(read(url, 0, target.subarray(0, 0)), 0);
  assert.equal(read(url, 6, target), 5);
  assert.equal(target.toString(), "world");
  assert.equal(read(url, 9, target), 2, "the end of the file");
  assert.equal(read(url, 11, target), 0);
  for (const other of [`${base}/files/notes.txt`, `${base}/files/00000000000000b0`, `${base}/head`, `${base}/files/../head`, "/etc/passwd"]) {
    assert.equal(read(other, 0, target.subarray(0, 0)), -1);
    assert.equal(read(other, 0, target), -1);
  }
  // As a new build of the image does. The running VM keeps the old file.
  fs.rmSync(path.join(dir, "files"), { recursive: true });
  fs.mkdirSync(path.join(dir, "files"));
  fs.writeFileSync(path.join(dir, "files", name), "HELLO WORLD");
  assert.equal(read(url, 0, target), 5);
  assert.equal(target.toString(), "hello");
});
