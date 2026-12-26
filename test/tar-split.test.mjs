import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Crc64, layerList } from "../lib/tar-split.mjs";

function crc(...parts) {
  const sum = new Crc64();
  for (const part of parts) sum.update(Buffer.from(part));
  return sum.digest();
}

function header(name, { size = 0, type = "0", prefix = "", magic = "ustar\x0000" } = {}) {
  const block = Buffer.alloc(512);
  Buffer.from(name).copy(block, 0);
  block.write("0000644\0", 100);
  block.write(size.toString(8).padStart(11, "0") + "\0", 124);
  block.write("        " + type, 148);
  block.write(magic, 257, "latin1");
  block.write(prefix, 345);
  block.write(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}
const padded = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);
const file = (name, content, options) => Buffer.concat([header(name, { ...options, size: content.length }), padded(Buffer.from(content))]);
const end = Buffer.alloc(1024);

async function list(t, archive) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-split-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const layer = path.join(dir, "layer.tar");
  fs.writeFileSync(layer, archive);
  const digest = "sha256:" + crypto.createHash("sha256").update(archive).digest("hex");
  const found = await layerList(layer, digest);
  return { dir, layer, digest, found, entries: found && zlib.gunzipSync(fs.readFileSync(found)).toString().trim().split("\n").map(line => JSON.parse(line)) };
}

test("the checksum is Go's CRC-64/ISO", () => {
  assert.equal(crc("123456789").toString("hex"), "b90956c775a41001");
  assert.deepEqual(crc("1234", "56789"), crc("123456789"));
});

test("the list and the files make up the exact archive again", async t => {
  const long = "long/" + "n".repeat(200), pax = "deep/" + "p".repeat(150) + "/å";
  const record = text => { let n = text.length; while (Buffer.byteLength(`${n} ${text}\n`) !== n) n++; return `${n} ${text}\n`; };
  const contents = { "./etc/hosts": "127.0.0.1", "usr/bin/tool": "x".repeat(3_000_000), [long]: "long", [pax]: "pax" };
  const archive = Buffer.concat([
    header("./etc/", { type: "5" }), file("./etc/hosts", contents["./etc/hosts"]),
    file("tool", contents["usr/bin/tool"], { prefix: "usr/bin" }), header("link", { type: "1" }), header("empty"),
    file("././@LongLink", long + "\0", { type: "L", magic: "ustar  \0" }), file("cut", contents[long], { magic: "ustar  \0" }),
    file("PaxHeaders/1", Buffer.from(record(`path=${pax}`)), { type: "x" }), file("cut2", contents[pax]),
    header(Buffer.from([0x66, 0xff])), end, Buffer.alloc(9000),
  ]);
  const { entries } = await list(t, archive);
  assert.deepEqual(entries.map(entry => entry.position), entries.map((_, i) => i));
  assert.deepEqual(entries.filter(entry => entry.type === 1).map(entry => entry.name ?? Buffer.from(entry.name_raw, "base64").toString("latin1")),
    ["./etc/", "./etc/hosts", "usr/bin/tool", "link", "empty", long, pax, "f\xff"]);
  const again = entries.map(entry => {
    if (entry.type === 2) return Buffer.from(entry.payload, "base64");
    if (!entry.size) return Buffer.alloc(0);
    assert.equal(entry.payload, crc(contents[entry.name]).toString("base64"));
    return Buffer.from(contents[entry.name]);
  });
  assert.ok(Buffer.concat(again).equals(archive));
});

test("Docker makes the list for unusual archives", async t => {
  for (const [reason, archive] of Object.entries({
    "same name twice": [file("a", "1"), file("./a", "2"), end],
    "unknown type": [header("a", { type: "S" }), end],
    "global header": [file("a", "9 a=bcd\n\n", { type: "g" }), end],
    "cut short": [header("a", { size: 5000 }), Buffer.alloc(100)],
    "wrong checksum": [header("a").fill(1, 0, 3), end],
    "no end": [header("a")],
  })) {
    const { dir, found } = await list(t, Buffer.concat(archive));
    assert.equal(found, null, reason);
    assert.deepEqual(fs.readdirSync(dir), ["layer.tar"], reason);
  }
});

test("no partial list stays when its file opens late", async t => {
  const open = fs.open;
  t.mock.method(fs, "open", (...args) => setTimeout(() => open(...args), 50));
  const { dir, found } = await list(t, Buffer.concat([header("a", { type: "S" }), end]));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(found, null);
  assert.deepEqual(fs.readdirSync(dir), ["layer.tar"]);
});

test("a damaged layer is removed, also when its list exists", async t => {
  const { dir, layer, digest, found } = await list(t, Buffer.concat([file("a", "one"), end]));
  assert.equal(await layerList(layer, digest), found);
  const bytes = fs.readFileSync(layer);
  bytes[512] ^= 1;
  fs.writeFileSync(layer, bytes);
  await assert.rejects(layerList(layer, digest), /is damaged/);
  assert.ok(!fs.existsSync(layer));
  fs.rmSync(found);
  fs.writeFileSync(layer, bytes);
  await assert.rejects(layerList(layer, digest), /is damaged/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
