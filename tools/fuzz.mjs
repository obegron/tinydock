// Feeds broken and random input to what reads from a VM, a registry or a web page.
//   node tools/fuzz.mjs [TARGET ...] [--seconds 50] [--seed N]
// Each target runs in a process of its own. A failure prints its seed, which repeats it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { seconds: { type: "string", default: "50" }, seed: { type: "string" }, only: { type: "string" } } });
const seconds = Number(values.seconds);

// ---- random input -----------------------------------------------------------
let state = 1;
const seedWith = text => { state = createHash("sha256").update(String(text)).digest().readUInt32LE(0) || 1; };
const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 2 ** 32; };
const below = n => Math.floor(random() * n), pick = list => list[below(list.length)], chance = share => random() < share;
const bytes = n => Buffer.from(Array.from({ length: n }, () => below(256)));
const EDGES = [0, 1, 2, 3, 4, 5, 19, 20, 60, 63, 64, 127, 128, 191, 192, 255];

// Like the usual fuzzers: flips, edge values, cuts, copies
function mutate(data, most = 6) {
  let out = Buffer.from(data);
  for (let i = below(most) + 1; i; i--) {
    const at = below(out.length || 1);
    switch (below(7)) {
      case 0: if (out.length) out[at] ^= 1 << below(8); break;
      case 1: if (out.length) out[at] = pick(EDGES); break;
      case 2: if (out.length > 1) out.writeUInt16BE(pick([0, 1, 20, 255, 256, 1500, 32767, 32768, 65535]), Math.min(at, out.length - 2)); break;
      case 3: out = out.subarray(0, at); break;
      case 4: out = Buffer.concat([out.subarray(0, at), bytes(below(20)), out.subarray(at)]); break;
      case 5: { const from = below(out.length || 1); out = Buffer.concat([out.subarray(0, at), out.subarray(from, from + below(40)), out.subarray(at)]); break; }
      case 6: out = Buffer.concat([out.subarray(0, at), out.subarray(at + below(20))]); break;
    }
  }
  return out;
}
const WORDS = ["", "a", "..", ".", "/", "//", "@", ":", "%", "%zz", "%00", "\0", "\n", "\r\n", "*", "?", "#", "\u{1F433}", "\ud800", "__proto__", "constructor", "toString", "-1", "0", "1e999", "NaN", "65536", "localhost", "127.0.0.1", "[::1]", "sha256:", "http://", "a".repeat(300), "\\", "\"", "'", "{", "}", "[", "]", "null", "é"];
const word = () => chance(0.7) ? pick(WORDS) : String.fromCharCode(...Array.from({ length: below(8) }, () => 32 + below(95)));
const text = (parts = 6) => Array.from({ length: below(parts) + 1 }, word).join("");
const json = (depth = 3) => { const kind = below(depth ? 8 : 6); return kind === 0 ? null : kind === 1 ? chance(0.5) : kind === 2 ? pick([0, -1, 1.5, 2 ** 53, 1e300, 80]) : kind < 6 ? text(2) : kind === 6 ? Array.from({ length: below(4) }, () => json(depth - 1)) : Object.fromEntries(Array.from({ length: below(4) }, () => [word(), json(depth - 1)])); };

// ---- packets ----------------------------------------------------------------
const sumOf = data => { let sum = 0; for (let i = 0; i < data.length; i += 2) sum += (data[i] << 8) | (data[i + 1] ?? 0); while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16); return ~sum & 0xffff; };
const pseudo = (ip, head) => { const body = ip.subarray(head), start = Buffer.alloc(12); ip.copy(start, 0, 12, 20); start[9] = ip[9]; start.writeUInt16BE(body.length, 10); return Buffer.concat([start, body]); };
const address = () => pick([[10, 0, 2, 15], [10, 0, 2, 101], [10, 0, 2, 2], [8, 8, 8, 8], [127, 0, 0, 1], [198, 18, 0, 1], [below(256), below(256), below(256), below(256)]]);
const name = () => Buffer.concat([...Array.from({ length: below(4) + 1 }, () => { const part = Buffer.from(pick(["other", "www", "example", "com", "x".repeat(63)])); return Buffer.concat([Buffer.from([part.length]), part]); }), Buffer.from([0])]);
function dnsMessage(answer = chance(0.5)) {
  const head = Buffer.alloc(12), kind = pick([1, 28, 5, 16, 255, 65]);
  head.writeUInt16BE(below(65536), 0); head.writeUInt16BE(answer ? 0x8180 : 0x0100, 2); head.writeUInt16BE(1, 4);
  const question = Buffer.concat([name(), Buffer.from([0, kind, 0, 1])]);
  if (!answer) return Buffer.concat([head, question]);
  const records = Array.from({ length: below(4) }, () => { const data = bytes(kind === 28 ? 16 : 4); return Buffer.concat([Buffer.from([0xc0, 12, 0, kind, 0, 1, 0, 0, 0, 60, 0, data.length]), data]); });
  head.writeUInt16BE(records.length, 6);
  return Buffer.concat([head, question, ...records]);
}
function hello() {
  const host = Buffer.from("example.com"), sni = Buffer.concat([Buffer.from([0, 0, 0, host.length + 5, 0, host.length + 3, 0, 0, host.length]), host]);
  const body = Buffer.concat([Buffer.from([3, 3]), bytes(32), Buffer.from([0, 0, 2, 19, 1, 1, 0, 0, sni.length]), sni]);
  return Buffer.concat([Buffer.from([22, 3, 1, (body.length + 4) >> 8, (body.length + 4) & 255, 1, 0, body.length >> 8, body.length & 255]), body]);
}
function ipPacket(depth = 1) {
  const protocol = pick([1, 6, 6, 17, 17, 47]), options = pick([0, 0, 0, 4, 40]), head = 20 + options;
  let body;
  if (protocol === 6) {
    body = Buffer.concat([Buffer.alloc(20), chance(0.5) ? Buffer.from("GET / HTTP/1.1\r\nHost: a\r\n\r\n") : chance(0.5) ? hello() : bytes(below(30))]);
    body.writeUInt16BE(pick([80, 443, 40000]), 0); body.writeUInt16BE(pick([80, 443, 2375]), 2); body.writeUInt32BE(below(2 ** 32), 4); body.writeUInt32BE(below(2 ** 32), 8); body[12] = 0x50; body[13] = pick([2, 16, 18, 24, 17, 4]);
  } else if (protocol === 17) {
    const payload = chance(0.7) ? dnsMessage() : bytes(below(30));
    body = Buffer.concat([Buffer.alloc(8), payload]);
    body.writeUInt16BE(pick([53, 40000]), 0); body.writeUInt16BE(pick([53, 67, 9999]), 2); body.writeUInt16BE(body.length, 4);
  } else if (protocol === 1) {
    const kind = pick([0, 8, 3, 11]);
    body = Buffer.concat([Buffer.from([kind, 0, 0, 0, 0, 0, 0, 0]), depth && kind !== 0 && kind !== 8 ? ipPacket(0).subarray(0, 28) : bytes(below(30))]);
    body.writeUInt16BE(sumOf(body), 2);
  } else body = bytes(below(30));
  const ip = Buffer.concat([Buffer.alloc(head), body]);
  ip[0] = 0x40 | head / 4; ip.writeUInt16BE(ip.length, 2); ip[8] = 64; ip[9] = protocol;
  Buffer.from(address()).copy(ip, 12); Buffer.from(address()).copy(ip, 16);
  ip.writeUInt16BE(sumOf(ip.subarray(0, head)), 10);
  if (protocol === 6) ip.writeUInt16BE(sumOf(pseudo(ip, head)), head + 16);
  if (protocol === 17 && chance(0.8)) ip.writeUInt16BE(sumOf(pseudo(ip, head)) || 0xffff, head + 6);
  return ip;
}
function ethernet(mac = Buffer.from([0x52, 0x54, 0, 0x12, 0x34, 0x56])) {
  const to = pick([Buffer.alloc(6, 255), Buffer.from([2, 0, 0, 0, 0x78, 101]), Buffer.from([0x52, 0x55, 10, 0, 2, 2])]);
  if (chance(0.15)) return Buffer.concat([to, mac, Buffer.from([8, 6, 0, 1, 8, 0, 6, 4, 0, pick([1, 2])]), mac, Buffer.from(address()), Buffer.alloc(6), Buffer.from(address())]);
  if (chance(0.1)) return Buffer.concat([to, mac, Buffer.from([0x86, 0xdd, 0x60, 0, 0, 0, 0, 20, pick([6, 17, 58]), 64]), bytes(32), bytes(20)]);
  return Buffer.concat([to, mac, Buffer.from([8, 0]), ipPacket()]);
}

// ---- targets ----------------------------------------------------------------
// Each returns what to do once. It throws for a failure.
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-fuzz-"));
const expected = (work, allowed) => { try { return work(); } catch (error) { if (!allowed(error)) throw error; } };
const alive = (port, path = "/_ping") => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port, path, agent: false, timeout: 10000 }, res => { res.resume(); res.on("end", () => resolve(res.statusCode)); }).on("timeout", () => reject(new Error("no answer any more"))).on("error", reject));
const REQUESTS = ["GET /v1.54/containers/json?all=1 HTTP/1.1\r\nHost: localhost\r\n\r\n", "POST /v1.54/containers/create?name=ab HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 69\r\n\r\n{\"Image\":\"alpine\",\"HostConfig\":{\"PortBindings\":{\"80/tcp\":[{}]}}}     ",
  "POST /images/create?fromImage=127.0.0.1:1/x&tag=latest HTTP/1.1\r\nHost: localhost\r\nX-Registry-Auth: e30=\r\nContent-Length: 0\r\n\r\n", "POST /exec/abc/start HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 2\r\n\r\n{}hello",
  "POST /build HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n", "POST /containers/ab/start HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n", "GET /capture?filter=tcp&vm=1 HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tinydock\r\n\r\n", "GET /session?vm=2 HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tinydock\r\n\r\n", "POST /checkpoint?name=a HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n", "GET /info HTTP/1.1\r\nHost: x\r\n\r\n"];
const ANSWERS = ["HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n[]", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nnull\r\n0\r\n\r\n", "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nabc", "HTTP/1.1 404 Not Found\r\nContent-Length: 15\r\n\r\n{\"message\":\"x\"}", "HTTP/1.1 201 Created\r\nContent-Length: 11\r\n\r\n{\"Id\":\"ab\"}", "HTTP/1.1 204 No Content\r\n\r\n"];
// A path that is text, or the request with a few broken bytes
const requestText = list => { const one = pick(list); return chance(0.4) ? Buffer.from(one.replace(/ \S+ /, () => ` /${text(4).replace(/[\s\0]/g, "")} `)) : chance(0.2) ? Buffer.from(one) : mutate(Buffer.from(one), 4); };
const throwAt = (port, data) => new Promise(resolve => {
  const socket = net.connect(typeof port === "number" ? { host: "127.0.0.1", port } : port);
  socket.on("error", () => {}).on("close", resolve).on("data", () => {});
  const cut = chance(0.3) ? below(data.length) : 0;
  if (cut) { socket.write(data.subarray(0, cut)); setTimeout(() => socket.write(data.subarray(cut)), below(5)); } else socket.write(data);
  setTimeout(() => { if (chance(0.5) && typeof port === "number") socket.resetAndDestroy(); else socket.end(); setTimeout(() => socket.destroy(), 20); }, below(30));
});

const targets = {
  async packets() {
    const { parse, readdress, outgoing, refusal, endOf, frameFor, macOf } = await import("../lib/link-packets.mjs");
    const peers = [{ name: "other", address: "10.0.2.101" }, { name: "www.example.com", address: "10.0.2.102" }];
    return () => {
      const good = ipPacket(), address = `10.0.2.${below(256)}`;
      // A packet that is right stays right with another address.
      const packet = parse(Buffer.from(good));
      assert.ok(packet, "a good packet is refused");
      readdress(packet, pick([12, 16]), address);
      const { data, head } = packet;
      assert.equal(sumOf(data.subarray(0, head)), 0, "wrong IP checksum");
      if (data[9] === 6 || (data[9] === 17 && data.readUInt16BE(head + 6))) assert.equal(sumOf(pseudo(data, head)), 0, "wrong TCP or UDP checksum");
      if (data[9] === 1) assert.equal(sumOf(data.subarray(head)), 0, "wrong ICMP checksum");
      const broken = parse(mutate(good));
      if (broken) { readdress(broken, 12, address); readdress(broken, 16, address); if (broken.flags !== undefined) { refusal(broken); endOf(broken); } frameFor(broken.data, macOf(address)); }
      outgoing(mutate(ethernet()), peers); outgoing(ethernet(), peers);
    };
  },

  async capture() {
    const { decoder, pcapHeader, pcapRecord, pcapReader, ownPacket, packetText, packetJson, payloadText, packetFilter } = await import("../lib/capture.mjs");
    const names = new Map(), decode = decoder(names), ports = new Set([40000]);
    const FILTER = ["port", "host", "net", "portrange", "src", "dst", "and", "or", "not", "(", ")", "tcp", "udp", "80", "1-2", "10.0.0.0/8", "::1/64", "example.com", "!", "&&", "99999999999"];
    return () => {
      const frame = chance(0.3) ? ethernet() : mutate(ethernet()), packet = decode({ time: Date.now(), data: frame });
      ownPacket(frame, ports);
      assert.match(packetText(packet), /^[^\x00-\x1f\x7f\x80-\x9f]*$/, "control characters for the terminal");
      if (packet.length) assert.match(payloadText(packet), /^[^\x00-\x08\x0b-\x1f\x7f\x80-\x9f]*$/, "control characters for the terminal");
      JSON.parse(packetJson(packet, true));
      const filter = Array.from({ length: below(8) }, () => pick(FILTER)).join(" ");
      expected(() => packetFilter(filter), ({ message }) => /^the filter/.test(message))?.(packet);
      // In any pieces, the same packets come out.
      const file = Buffer.concat([pcapHeader(), pcapRecord({ time: 1, data: frame }), pcapRecord({ time: 2, data: frame })]), found = [];
      const read = pcapReader(({ data }) => found.push(data));
      for (let at = 0; at < file.length;) { const size = below(80) + 1; read(file.subarray(at, at += size)); }
      assert.equal(found.length, 2);
      assert.deepEqual(Buffer.from(found[1]), frame);
      if (names.size > 10000) names.clear();
    };
  },

  async texts() {
    const { parseReference, decodeRegistryAuth } = await import("../lib/fast-pull.mjs"), { readMocks } = await import("../lib/mock.mjs"), { frame, frames } = await import("../lib/session.mjs"), { parseIndex } = await import("../lib/snapshot/format.mjs"), { findBackend } = await import("../lib/cluster/ingress.mjs"), { refusal } = await import("../lib/api-guard.mjs");
    const dir = folder(), file = path.join(dir, "mock.json");
    return () => {
      parseReference(text(), chance(0.5) ? text(2) : undefined);
      decodeRegistryAuth(chance(0.5) ? Buffer.from(JSON.stringify(json())).toString("base64url") : text());
      fs.writeFileSync(file, chance(0.8) ? JSON.stringify({ [pick(["", "GET ", "POST https://"]) + text(3)]: chance(0.5) ? json() : { [pick(["status", "headers", "json", "text", "file", "delay", "fail", "match", "same"])]: json() } }) : text());
      for (const rule of expected(() => readMocks(file), error => error.message.startsWith(file)) ?? []) for (const one of [rule.name, rule.host, rule.path]) new RegExp(one).test(text());
      expected(() => parseIndex(Buffer.from(JSON.stringify(json()))), error => error.constructor === Error);
      refusal({ headers: Object.fromEntries([["host", text(3)], ["origin", text(2)], ["sec-fetch-site", text(1)]].filter(() => chance(0.5))) }, pick(["127.0.0.1", "0.0.0.0", undefined]));
      findBackend([{ metadata: { namespace: "a" }, spec: { rules: [{ host: text(2), http: { paths: [{ path: text(2), backend: {} }] } }] } }], text(2), "/" + text());
      const sent = Array.from({ length: below(5) }, () => [pick(["O", "E", "X"]), bytes(below(300))]), got = [], take = frames((type, data) => got.push([type, Buffer.from(data)])), all = Buffer.concat(sent.map(one => frame(...one)));
      for (let at = 0; at < all.length;) { const size = below(90) + 1; take(all.subarray(at, at += size)); }
      assert.deepEqual(got, sent);
      const open = frames(() => {}); open(bytes(below(40)));
    };
  },

  // Any request of the VM stays in the folder. The fuzzer itself runs in a box, see below.
  async share() {
    const { Share } = await import("../lib/share.mjs");
    const base = path.join(folder(), "a/b/c/d/e/f"), root = path.join(base, "shared"), secret = path.join(base, "secret");
    fs.mkdirSync(path.join(root, "one/two"), { recursive: true }); fs.writeFileSync(secret, "private key"); fs.mkdirSync(path.join(base, "other")); fs.chmodSync(secret, 0o640);
    const look = () => JSON.stringify([fs.readdirSync(base).sort(), fs.readdirSync(path.join(base, "other")), fs.readFileSync(secret, "utf8"), fs.statSync(secret).mode, fs.statSync(secret).mtimeMs, fs.statSync(path.join(base, "other")).mode]);
    const before = look(), share = new Share(root);
    const part = () => pick(["one", "two", "x", "y", "link", "..", ".", "", "secret", "other", "shared", "\0", "é", "\\", "x".repeat(256)]);
    const place = () => pick(["/", "", "//"]) + Array.from({ length: below(5) }, part).join("/"); // at most four up, which stays in this folder
    const OPS = ["getattr", "readdir", "readlink", "open", "read", "write", "create", "mkdir", "chmod", "unlink", "rmdir", "rename", "symlink", "truncate", "utimens", "statfs", "toString"];
    const number = () => pick(["0", "1", "2", "10", "-1", "-2", "4096", "70000", "NaN", "", "1e3", "9007199254740993", "1e30"]);
    let done = 0;
    return () => {
      const op = pick(OPS), q = new URLSearchParams({ op, path: place() });
      for (const key of ["off", "len", "flags", "atime", "mtime"]) if (chance(0.9)) q.set(key, number());
      if (chance(0.9)) q.set("size", pick(["0", "5", "70000", "-1", "NaN"]));
      if (op === "write") q.set("off", pick(["0", "5", "70000", "-1", "NaN"]));
      if (chance(0.5)) q.set("mode", pick(["644", "755", "0", "777", "7777", "x", "-1", "99999999999"]));
      if (chance(0.3)) q.set("trunc", "1"); if (chance(0.3)) q.set("excl", "1"); if (chance(0.3)) q.set("opened", "1");
      if (op === "rename") q.set("to", place());
      if (op === "symlink") q.set("target", pick(["../secret", secret, "../other", "..", ".", "one", "link", base, "../../shared", "x"]));
      const answer = share.handle(q, chance(0.8) ? bytes(below(60)) : undefined);
      assert.ok(Buffer.isBuffer(answer) && answer.length >= 4, "no answer");
      const code = answer.readInt32LE(0);
      assert.ok(code >= -133 && code <= 16 << 20, `a strange code ${code}`);
      assert.ok(!answer.includes("private key"), "read the secret");
      assert.equal(look(), before, `changed something outside: ${q}`);
      if (!(fs.statSync(root).mode & 0o700)) fs.chmodSync(root, 0o755);
      if (++done % 500 === 0) { fs.chmodSync(root, 0o755); for (const entry of fs.readdirSync(root)) { if (fs.lstatSync(path.join(root, entry)).isDirectory()) spawnSync("chmod", ["-R", "u+rwx", path.join(root, entry)]); fs.rmSync(path.join(root, entry), { recursive: true, force: true }); } fs.chmodSync(root, 0o755); fs.mkdirSync(path.join(root, "one/two"), { recursive: true }); }
    };
  },

  // A list that is made brings back exactly the same archive.
  async layers() {
    const { layerList } = await import("../lib/tar-split.mjs"), { LayerImage } = await import("../lib/erofs.mjs"), zlib = await import("node:zlib");
    const dir = folder(), file = path.join(dir, "layer.tar");
    const octal = (value, size) => Buffer.from(value.toString(8).padStart(size - 1, "0") + "\0");
    const finish = block => { block.fill(32, 148, 156); let sum = 0; for (const byte of block) sum += byte; octal(sum, 7).copy(block, 148); block[155] = 32; return block; };
    const pad = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);
    function entry(type, name, data, link = "") {
      const block = Buffer.alloc(512);
      Buffer.from(name).copy(block, 0, 0, 100); octal(0o644, 8).copy(block, 100); octal(below(2000), 8).copy(block, 108); octal(0, 8).copy(block, 116); octal(data.length, 12).copy(block, 124); octal(below(2 ** 31), 12).copy(block, 136);
      block[156] = type.charCodeAt(0); Buffer.from(link).copy(block, 157, 0, 100); block.write("ustar\0" + "00", 257, "latin1");
      if (chance(0.15)) mutate(block, 2).copy(block); // and then a right checksum
      if (chance(0.1)) { const at = pick([100, 108, 124, 136, 329]); bytes(8).copy(block, at); }
      return Buffer.concat([finish(block), pad(data)]);
    }
    const place = () => pick(["", "./", "/", "../"]) + Array.from({ length: below(4) + 1 }, () => pick(["a", "b", "etc", "..", ".wh.a", ".wh..wh..opq", "", "x".repeat(40), "é"])).join("/");
    const record = (key, value) => { const body = ` ${key}=${value}\n`; let size = Buffer.byteLength(body); for (let all; (all = Buffer.byteLength(String(size) + body)) !== size;) size = all; return size + body; };
    return async () => {
      const parts = [];
      for (let i = below(8); i; i--) {
        if (chance(0.25)) parts.push(entry("x", "pax", Buffer.from(chance(0.8) ? record(pick(["path", "linkpath", "size", "mtime", "uid", "SCHILY.xattr.user.a", "SCHILY.xattr.trusted.overlay.opaque", "GNU.sparse.map"]), pick([place(), "1", "-1", "1e9", "12.5", "", "999999999999999999999"])) : text())));
        if (chance(0.1)) parts.push(entry(pick(["L", "K"]), "long", Buffer.from(place() + "\0")));
        const type = pick(["0", "0", "0", "5", "5", "1", "2", "3", "4", "6", "7", "g", "S"]);
        parts.push(entry(type, place() + (type === "5" ? "/" : ""), "07".includes(type) ? bytes(pick([0, 1, 511, 512, 513, below(2000)])) : Buffer.alloc(0), place()));
      }
      let tar = Buffer.concat([...parts, Buffer.alloc(1024), ...(chance(0.2) ? [bytes(below(600))] : [])]);
      if (chance(0.2)) tar = mutate(tar);
      fs.writeFileSync(file, tar);
      const image = new LayerImage(), list = await layerList(file, "sha256:" + createHash("sha256").update(tar).digest("hex"), undefined, one => image.add(one));
      if (list) {
        let at = 0;
        for (const line of zlib.gunzipSync(fs.readFileSync(list)).toString().trim().split("\n").filter(Boolean)) {
          const { type, payload, size = 0 } = JSON.parse(line);
          if (type === 1) { at += size; continue; }
          const data = Buffer.from(payload, "base64");
          assert.ok(data.equals(tar.subarray(at, at + data.length)), `the list differs at ${at}`);
          at += data.length;
        }
        assert.equal(at, tar.length, "the list has another size");
        if (!image.problem) {
          await image.write(file, path.join(dir, "image")).catch(error => { if (error.constructor.name !== "Unsupported") throw error; });
        }
        fs.rmSync(list);
      }
    };
  },

  // Broken requests, and broken answers of the Docker in the VM
  async docker() {
    const { startDockerProxy } = await import("../lib/docker-proxy.mjs");
    const upstream = net.createServer(socket => { socket.on("error", () => {}).on("data", () => { if (chance(0.1)) return socket.destroy(); socket.write(calm ? ANSWERS[0] : chance(0.5) ? pick(ANSWERS) : mutate(Buffer.from(pick(ANSWERS)), 4)); if (chance(0.3)) socket.end(); }); }).listen(0, "127.0.0.1");
    let calm = false;
    await once(upstream, "listening");
    const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: upstream.address().port, fastPullEnabled: true, cacheDir: folder(), vm: { run: async () => "" }, log() {}, choosePorts: config => config, checkPorts: async () => undefined, mapMounts: () => {} });
    const { port } = proxy.address();
    return async () => {
      await Promise.all(Array.from({ length: 20 }, () => throwAt(port, requestText(REQUESTS))));
      if (chance(0.1)) { calm = true; let works = 0; for (let i = 0; i < 20 && !works; i++) works = await alive(port).catch(() => 0); calm = false; assert.ok(works, "the proxy does not answer any more"); }
    };
  },

  // What other programs on this computer can send to a VM's own socket
  async registry() {
    process.env.HOME = folder();
    const { register } = await import("../lib/registry.mjs"), dir = path.join(process.env.HOME, "vms");
    const entry = await register({ name: "fuzz", dir, info: () => ({ type: "vm", vms: [] }), session: async () => { throw new Error("no"); }, capture: undefined, actions: { checkpoint: async ({ name }) => ({ name }) } });
    const file = fs.readdirSync(dir, { recursive: true }).find(one => one.endsWith("fuzz.json")), { socket } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    const where = typeof socket === "string" ? { path: socket } : socket.port;
    void entry;
    return async () => {
      await Promise.all(Array.from({ length: 20 }, () => throwAt(where, requestText(REQUESTS))));
      assert.match(await new Promise((resolve, reject) => http.get({ ...(typeof where === "number" ? { host: "127.0.0.1", port: where } : { socketPath: socket }), path: "/info", agent: false }, async res => { let all = ""; for await (const chunk of res) all += chunk; resolve(all); }).on("error", reject)), /"name":"fuzz"|^$/);
    };
  },

  // The network process: packets from the VM, and requests to its ports
  async relay() { return relayTarget({}); },
  async "relay-rules"() { return relayTarget({ network: "example.com,10.0.0.0/8:443" }); },
  async "relay-sink"() { return relayTarget({ network: "sink" }); },
};

async function relayTarget({ network }) {
  const { Relay, networkRules } = await import("../lib/relay.mjs");
  const WebSocket = createRequire(createRequire(import.meta.url).resolve("rootlessrelay"))("ws");
  const relay = await new Relay({ network, env: { ...(network ? networkRules(network) : {}), DNS_SERVER_IP: "127.0.0.1" } }).start();
  process.on("exit", () => relay.child.kill());
  let gone;
  relay.child.on("exit", (code, signal) => { gone = new Error(`the network process has ended: ${code ?? signal}. Its log: ${relay.logFile}`); });
  const docker = (await relay.forwardLocal("10.0.2.15", 2375)).host_port, web = (await relay.forwardLocal("10.0.2.15", 80)).host_port;
  const open = async () => { const socket = new WebSocket(relay.wsUrl); socket.on("error", () => {}).on("message", data => { if (String(data).startsWith("ping:")) socket.send("pong:" + String(data).slice(5)); }); await once(socket, "open"); return socket; };
  let socket = await open();
  const mac = Buffer.from([0x52, 0x54, 0, 0x12, 0x34, 0x56]);
  // Nothing leaves this computer: only its own addresses, which the fuzzer's own ports answer or refuse.
  const local = frame => { if (frame.length >= 34 && frame.readUInt16BE(12) === 0x800 && frame[30] !== 10 && frame[30] !== 127) Buffer.from([127, 0, 0, 1]).copy(frame, 30); return frame; };
  return async () => {
    if (gone) throw gone;
    for (let i = 0; i < 50; i++) socket.send(local(chance(0.5) ? ethernet(mac) : mutate(ethernet(mac))));
    if (chance(0.05)) socket.send(bytes(below(20))); if (chance(0.05)) socket.send(text());
    await Promise.all(Array.from({ length: 5 }, () => throwAt(pick([docker, web, relay.wsPort]), requestText(REQUESTS))));
    if (socket.readyState !== 1) socket = await open();
    assert.ok(Array.isArray(await relay.api("GET", "/api/rules")), "the network process does not answer any more");
  };
}

// ---- running ----------------------------------------------------------------
async function runOne(name) {
  const seed = values.seed ?? String(Date.now()), fail = error => {
    console.log(`FAILED ${name}, seed ${current}: ${error?.stack ?? error}`);
    process.exit(1);
  };
  let current = seed, count = 0;
  process.on("uncaughtException", fail); process.on("unhandledRejection", fail);
  seedWith(seed);
  const step = await targets[name](), end = Date.now() + seconds * 1000;
  // With --seed, only the round that failed.
  do {
    current = values.seed ?? `${seed}-${count}`;
    seedWith(current);
    const begun = Date.now();
    try { await step(); } catch (error) { fail(error); }
    if (Date.now() - begun > 20000) fail(new Error(`took ${Date.now() - begun} ms`));
    count++;
    if (count % 50 === 0) await new Promise(setImmediate);
  } while (Date.now() < end && !values.seed);
  console.log(`${name}: ${count} rounds, nothing found`);
  process.exit(0);
}

if (values.only) await runOne(values.only);
else {
  const wanted = positionals.length ? positionals : Object.keys(targets), box = process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;
  const unknown = wanted.find(name => !Object.hasOwn(targets, name));
  if (unknown) { console.error(`unknown target ${unknown}. There are: ${Object.keys(targets).join(", ")}`); process.exit(2); }
  if (wanted.includes("share") && !box) console.log("share is left out: it needs bwrap, which keeps this computer's files safe if it finds a way out");
  const codes = await Promise.all(wanted.filter(name => name !== "share" || box).map(async name => {
    const own = [process.execPath, fileURLToPath(import.meta.url), "--only", name, "--seconds", values.seconds, ...(values.seed ? ["--seed", values.seed] : [])];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-fuzz-"));
    // Without a way to change files or to reach the internet
    const command = box ? ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-net", "--die-with-parent", "--setenv", "TMPDIR", "/tmp", ...own] : own;
    const [code] = await once(spawn(command[0], command.slice(1), { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, TMPDIR: tmp } }), "exit");
    fs.rmSync(tmp, { recursive: true, force: true });
    return code;
  }));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
