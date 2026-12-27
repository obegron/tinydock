import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Share } from "../lib/share.mjs";

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-share-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const share = new Share(dir);
  const call = (op, file, options = {}, body) => {
    const answer = share.handle(new URLSearchParams({ op, path: `/${file}`, ...options }), body && Buffer.from(body));
    return { code: answer.readInt32LE(0), text: String(answer.subarray(4)) };
  };
  return { call, file: name => path.join(dir, name), read: name => fs.readFileSync(path.join(dir, name), "utf8") };
}
const errno = name => -os.constants.errno[name], READ = 0, WRITE = 1;

test("a shorter text over a longer file leaves nothing of the old one", t => {
  const { call, read, file } = setup(t);
  fs.writeFileSync(file("a"), "a long old text");
  assert.equal(call("open", "a", { flags: WRITE }).code, 0);
  assert.equal(read("a"), "a long old text", "opening alone changes nothing");
  assert.equal(call("open", "a", { flags: WRITE, trunc: 1 }).code, 0);
  assert.equal(read("a"), "");
  assert.equal(call("write", "a", { off: 0 }, "short").code, 5);
  assert.equal(read("a"), "short");
  // The host made the file since the VM looked.
  assert.equal(call("create", "a", { mode: "644", excl: 1 }).code, errno("EEXIST"));
  assert.equal(read("a"), "short");
  assert.equal(call("create", "a", { mode: "644", trunc: 1 }).code, 0);
  assert.equal(read("a"), "");
});

test("a file that is read-only can be written by who has opened it before, as Git does", { skip: process.getuid?.() === 0 }, t => {
  const { call, read, file } = setup(t), mode = () => fs.statSync(file("object")).mode & 0o200;
  assert.equal(call("create", "object", { mode: "444" }).code, 0);
  assert.equal(call("write", "object", { off: 0 }, "content").code, 7);
  assert.equal(read("object"), "content");
  assert.equal(call("truncate", "object", { size: 4, opened: 1 }).code, 0);
  assert.equal(read("object"), "cont");
  assert.equal(mode(), 0, "and it still is read-only");
  // Nobody can open it for writing, or empty it by its name.
  assert.ok([errno("EACCES"), errno("EPERM")].includes(call("open", "object", { flags: WRITE, trunc: 1 }).code));
  assert.ok([errno("EACCES"), errno("EPERM")].includes(call("truncate", "object", { size: 0 }).code));
  assert.equal(call("open", "object", { flags: READ }).code, 0);
  assert.equal(call("read", "object", { off: 0, len: 100 }).text, "cont");
});
