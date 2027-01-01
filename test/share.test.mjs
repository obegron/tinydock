import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

test("a link is never followed out of the folder, even when the VM asks past its own kernel", { skip: process.platform === "win32" }, t => {
  const { call, file, read } = setup(t), outside = fs.mkdtempSync(path.join(os.tmpdir(), "td-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret"), "secret");
  fs.chmodSync(path.join(outside, "secret"), 0o600);
  for (const [name, target] of [["door", "secret"], ["new", "made"], ["folder", ""]]) assert.equal(call("symlink", name, { target: path.join(outside, target) }).code, 0);
  for (const [op, options, body] of [["open", { flags: READ }], ["open", { flags: WRITE, trunc: 1 }], ["read", { off: 0, len: 10 }], ["write", { off: 0 }, "changed"],
    ["truncate", { size: 0 }], ["truncate", { size: 0, opened: 1 }], ["chmod", { mode: "777" }], ["create", { mode: "644", trunc: 1 }]]) {
    assert.deepEqual(call(op, "door", options, body), { code: -116, text: "" }, op);
  }
  assert.equal(call("create", "new", { mode: "644" }).code, -116);
  assert.equal(call("readdir", "folder").code, -116);
  assert.equal(call("getattr", "folder/secret").code, errno("EACCES"));
  assert.deepEqual(fs.readdirSync(outside), ["secret"]);
  assert.equal(fs.readFileSync(path.join(outside, "secret"), "utf8"), "secret");
  assert.equal(fs.statSync(path.join(outside, "secret")).mode & 0o777, 0o600);
  // The links themselves are ordinary.
  assert.equal(call("readlink", "door").text, path.join(outside, "secret"));
  assert.equal(call("rename", "door", { to: "/door2" }).code, 0);
  assert.equal(call("unlink", "door2").code, 0);
  // Links inside the folder go through the VM's kernel, which asks for what they lead to.
  fs.writeFileSync(file("a"), "x");
  assert.equal(call("write", "a", { off: 0 }, "y").code, 1);
  assert.equal(read("a"), "y");
});

test("the folder itself stays where it is, as a folder", { skip: process.platform === "win32" }, t => {
  const { call, file } = setup(t), outside = fs.mkdtempSync(path.join(os.tmpdir(), "td-outside-")), root = path.dirname(file("x"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  for (const name of ["", "/", ".", "a/.."]) {
    for (const [op, options] of [["rmdir"], ["unlink"], ["symlink", { target: outside }], ["rename", { to: "/elsewhere" }], ["mkdir", { mode: "755" }], ["chmod", { mode: "777" }], ["create", { mode: "644" }], ["truncate", { size: 0 }]]) {
      assert.equal(call(op, name, options).code, errno("EBUSY"), `${op} ${name}`);
    }
  }
  fs.mkdirSync(file("sub"));
  assert.equal(call("rename", "sub", { to: "/" }).code, errno("EBUSY"));
  assert.ok(fs.lstatSync(root).isDirectory());
  assert.equal(call("getattr", "").code, 0);
  // Nor set-user-ID programs
  assert.equal(call("create", "tool", { mode: "4755" }).code, 0);
  assert.equal(call("chmod", "tool", { mode: "6755" }).code, 0);
  assert.equal(fs.statSync(file("tool")).mode & 0o7777, 0o755);
  assert.equal(call("mkdir", "shared", { mode: "3777" }).code, 0);
  assert.equal(fs.statSync(file("shared")).mode & 0o6000, 0);
  if (process.platform === "linux") assert.equal(fs.statSync(file("shared")).mode & 0o7000, 0o1000); // mkdir on a Mac leaves this bit out
});

test("a pipe in the folder does not keep the VM waiting", { skip: process.platform === "win32", timeout: 10_000 }, t => {
  const { call, file } = setup(t);
  execFileSync("mkfifo", [file("pipe")]);
  assert.equal(call("read", "pipe", { off: 0, len: 1 }).code, errno("EINVAL"));
  assert.equal(call("open", "pipe", { flags: READ }).code, errno("EINVAL"));
});

test("errors have Linux's numbers, and a name that is no UTF-8 is refused", t => {
  const { call } = setup(t);
  call("mkdir", "full", { mode: "755" });
  call("create", "full/a", { mode: "644" });
  assert.equal(call("rmdir", "full").code, -39);
  assert.equal(call("getattr", "none").code, -2);
  assert.equal(call("create", "a\uFFFD", { mode: "644" }).code, -84);
  if (process.platform === "win32") for (const name of [".\\..", "full\\a", "a:b"]) assert.equal(call("getattr", name).code, -22, name);
});

test("a whole disk can be shared", { skip: process.platform === "win32" }, () => {
  const share = new Share("/"), code = name => share.handle(new URLSearchParams({ op: "getattr", path: name })).readInt32LE(0);
  assert.deepEqual([code("/"), code("/etc"), code(import.meta.filename)], [0, 0, 0]);
});
