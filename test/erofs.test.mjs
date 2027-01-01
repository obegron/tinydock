import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LayerImage } from "../lib/erofs.mjs";
import { layerList } from "../lib/tar-split.mjs";

function header(name, { size = 0, type = "0", mode = 0o644, uid = 0, gid = 0, mtime = 1000, link = "", major = 0, minor = 0 } = {}) {
  const block = Buffer.alloc(512), octal = (value, at, length) => block.write(value.toString(8).padStart(length - 1, "0") + "\0", at);
  block.write(name, 0);
  octal(mode, 100, 8); octal(uid, 108, 8); octal(gid, 116, 8); octal(size, 124, 12); octal(mtime, 136, 12);
  block.write("        " + type, 148);
  block.write(link, 157);
  block.write("ustar\x0000", 257, "latin1");
  octal(major, 329, 8); octal(minor, 337, 8);
  block.write(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}
const padded = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);
const file = (name, content, options) => Buffer.concat([header(name, { ...options, size: content.length }), padded(Buffer.from(content))]);
const folder = (name, options) => header(name, { type: "5", mode: 0o755, ...options });
const record = (key, value) => {
  const rest = Buffer.concat([Buffer.from(` ${key}=`), Buffer.from(value), Buffer.from("\n")]);
  let n = rest.length;
  while (String(n).length + rest.length !== n) n++;
  return Buffer.concat([Buffer.from(String(n)), rest]);
};
const pax = (...records) => file("pax", Buffer.concat(records), { type: "x" });
const end = Buffer.alloc(1024);

async function make(t, ...parts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-erofs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const layer = path.join(dir, "layer.tar"), archive = Buffer.concat([...parts, end]), target = path.join(dir, "image");
  fs.writeFileSync(layer, archive);
  const digest = "sha256:" + crypto.createHash("sha256").update(archive).digest("hex");
  const images = [new LayerImage(), new LayerImage()];
  // The second time the list exists already.
  for (const image of images) await layerList(layer, digest, undefined, entry => image.add(entry));
  const size = await images[0].write(layer, target);
  if (size === null) return { problem: images[0].problem };
  const data = fs.readFileSync(target);
  assert.equal(await images[1].write(layer, target), size);
  assert.ok(fs.readFileSync(target).equals(data));
  return { size, data, files: read(data) };
}

// Reads an image the way Linux does, with a binary search for each name.
function read(data) {
  assert.equal(data.readUInt32LE(1024), 0xe0f5e1e2);
  assert.equal(data.length, data.readUInt32LE(1024 + 36) * 4096);
  const files = {};
  const inode = nid => {
    const at = nid * 32, format = data.readUInt16LE(at), size = Number(data.readBigUInt64LE(at + 8)), mode = data.readUInt16LE(at + 4);
    const count = data.readUInt16LE(at + 2), attributes = count ? 12 + (count - 1) * 4 : 0, xattrs = {};
    for (let x = at + 64 + 12; x < at + 64 + attributes;) {
      const name = data.readUInt8(x), value = data.readUInt16LE(x + 2);
      xattrs[`${data.readUInt8(x + 1)}:${data.toString("latin1", x + 4, x + 4 + name)}`] = data.toString("latin1", x + 4 + name, x + 4 + name + value);
      x += Math.ceil((4 + name + value) / 4) * 4;
    }
    const inline = format === 5, tail = inline ? size % 4096 : 0, start = data.readUInt32LE(at + 16);
    assert.ok(format === 1 || inline);
    if (inline) assert.equal(Math.floor(at / 4096), Math.floor((at + 64 + attributes + tail - 1) / 4096), "the end of a file is in the block of its inode");
    const special = [0o20000, 0o60000, 0o10000].includes(mode & 0o170000);
    const content = special ? undefined : Buffer.concat([data.subarray(start * 4096, start * 4096 + size - tail), data.subarray(at + 64 + attributes, at + 64 + attributes + tail)]);
    return { nid, mode: mode.toString(8), owner: `${data.readUInt32LE(at + 24)}:${data.readUInt32LE(at + 28)}`,
      time: Number(data.readBigUInt64LE(at + 32)) + data.readUInt32LE(at + 40) / 1e9, links: data.readUInt32LE(at + 44), xattrs, rdev: special ? start : undefined, content };
  };
  const walk = (name, node) => {
    files[name || "/"] = node;
    if (!node.mode.startsWith("4")) return;
    const names = [];
    for (let block = 0; block < node.content.length; block += 4096) {
      const part = node.content.subarray(block, block + 4096), count = part.readUInt16LE(8) / 12;
      for (let i = 0; i < count; i++) {
        const next = i + 1 < count ? part.readUInt16LE((i + 1) * 12 + 8) : part.length;
        const text = part.toString("latin1", part.readUInt16LE(i * 12 + 8), next).replace(/\0+$/, "");
        const child = inode(Number(part.readBigUInt64LE(i * 12)));
        assert.equal(part.readUInt8(i * 12 + 10), { 8: 1, 4: 2, 2: 3, 6: 4, 1: 5, 10: 7 }[parseInt(child.mode, 8) >> 12]);
        names.push(text);
        if (text !== "." && text !== "..") walk(`${name}/${text}`, child);
      }
    }
    assert.deepEqual(names, [...names].sort());
    assert.ok(names.includes(".") && names.includes(".."));
  };
  walk("", inode(data.readUInt16LE(1024 + 14)));
  return files;
}

test("an image holds the files as Docker would unpack them", async t => {
  const large = crypto.randomBytes(5_000_000), exact = crypto.randomBytes(8192), awkward = crypto.randomBytes(4096 * 3 + 4090);
  const { size, files } = await make(t,
    folder("./", { mode: 0o700, mtime: 5 }), folder("etc/", { mode: 0o1777, uid: 3 }), file("etc/hosts", "127.0.0.1", { mode: 0o4755, uid: 1, gid: 2 }),
    file("usr/bin/tool", large), file("exact", exact), file("awkward", awkward), header("empty"),
    header("link", { type: "2", link: "usr/bin/tool" }), header("hard", { type: "1", link: "./usr/bin/tool", mode: 0o755 }),
    header("null", { type: "3", major: 1, minor: 300 }), header("pipe", { type: "6" }),
    pax(record("uid", "3000000"), record("mtime", "12.5"), record("SCHILY.xattr.security.capability", "\x01\x00\x02"), record("SCHILY.xattr.user.a", "b")), file("special", "x"));
  assert.equal(size, 9 + large.length + exact.length + awkward.length + 12 + 1);
  assert.equal(files["/"].mode, "40700");
  assert.equal(files["/"].time, 5);
  assert.equal(files["/etc"].mode, "41777");
  assert.equal(files["/etc/hosts"].mode, "104755");
  assert.equal(files["/etc/hosts"].owner, "1:2");
  assert.equal(files["/etc/hosts"].content.toString(), "127.0.0.1");
  assert.ok(files["/usr/bin/tool"].content.equals(large));
  assert.ok(files["/exact"].content.equals(exact));
  assert.ok(files["/awkward"].content.equals(awkward));
  assert.equal(files["/empty"].content.length, 0);
  assert.equal(files["/link"].content.toString(), "usr/bin/tool");
  assert.equal(files["/hard"].nid, files["/usr/bin/tool"].nid);
  assert.equal(files["/hard"].links, 2);
  assert.equal(files["/hard"].mode, "100755");
  assert.equal(files["/null"].rdev, (300 & 0xff) | (1 << 8) | (0x100 << 12));
  assert.equal(files["/usr"].mode, "40755", "a folder that the archive does not mention");
  assert.equal(files["/usr"].links, 3);
  assert.deepEqual([files["/special"].owner, files["/special"].time], ["3000000:0", 12.5]);
  assert.deepEqual(files["/special"].xattrs, { "6:capability": "\x01\x00\x02", "1:a": "b" });
});

test("removed files and replaced folders are marked for overlayfs", async t => {
  const { files } = await make(t, folder("etc/"), header("etc/.wh.hosts"), folder("var/"), header("var/.wh..wh..opq"), file("var/new", "1"));
  assert.deepEqual(Object.keys(files).sort(), ["/", "/etc", "/etc/hosts", "/var", "/var/new"]);
  assert.deepEqual([files["/etc/hosts"].mode, files["/etc/hosts"].rdev], ["20000", 0]);
  assert.deepEqual(files["/var"].xattrs, { "4:overlay.opaque": "y" });
});

test("folders with many files, and names that are not text", async t => {
  const names = Array.from({ length: 3000 }, (_, i) => `many/${"n".repeat(i % 90)}${i}`);
  const odd = header("x");
  odd[0] = 0xff;
  odd.write((parseInt(odd.toString("latin1", 148, 154), 8) - 0x78 + 0xff).toString(8).padStart(6, "0"), 148);
  const { files } = await make(t, ...names.map(name => file(name, name)), file("-first", "a"), odd);
  for (const name of names) assert.equal(files[`/${name}`].content.toString(), name);
  assert.ok(files["/\xff"] && files["/-first"]);
});

test("Docker unpacks what an image cannot hold", async t => {
  for (const [reason, parts] of Object.entries({
    "a link to a file of another layer": [header("a", { type: "1", link: "missing" })],
    "a path outside the layer": [file("../a", "1")],
    "a root that is not a folder": [file("a", "1"), header("./", { type: "1", link: "a" })],
    "a path through something that is not a folder": [header("a", { type: "2", link: "b" }), file("a/c", "1")],
    "the same name twice": [file("a/b", "1"), header("a")],
    "files of aufs": [header(".wh..wh.plnk")],
    "attributes of overlayfs": [pax(record("SCHILY.xattr.trusted.overlay.redirect", "x")), file("a", "1")],
  })) assert.equal((await make(t, ...parts)).problem, reason);
});
