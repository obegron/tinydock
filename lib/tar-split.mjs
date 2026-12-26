// Docker keeps a list of every layer's tar headers and file checksums, to
// rebuild the exact layer for a push or save. Making it takes the VM longer
// than writing the files, so make it here. The format is that of
// github.com/vbatts/tar-split: gzipped JSON lines, in which a segment (type 2)
// holds raw bytes and a file (type 1) stands for content that is on disk.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { once } from "node:events";
import { finished } from "node:stream/promises";

// CRC-64/ISO as in Go's hash/crc64. Only the upper half of its table is used.
const table = new Uint32Array(256).map((_, byte) => {
  let hi = 0, lo = byte;
  for (let i = 0; i < 8; i++) {
    const odd = lo & 1;
    lo = (lo >>> 1) | (hi << 31);
    hi = (hi >>> 1) ^ (odd ? 0xd8000000 : 0);
  }
  return hi;
});

export class Crc64 {
  hi = ~0;
  lo = ~0;
  update(bytes) {
    let { hi, lo } = this;
    for (let i = 0; i < bytes.length; i++) {
      const entry = table[(lo ^ bytes[i]) & 255];
      lo = (lo >>> 8) | (hi << 24);
      hi = (hi >>> 8) ^ entry;
    }
    this.hi = hi;
    this.lo = lo;
  }
  digest() {
    const sum = Buffer.alloc(8);
    sum.writeInt32BE(~this.hi, 0);
    sum.writeInt32BE(~this.lo, 4);
    return sum;
  }
}

// Thrown for archives that Go might read differently. Docker then does it.
export class Unsupported extends Error {}
export const refuse = reason => { throw new Unsupported(reason); };

export const text = (block, start, length) => {
  const field = block.subarray(start, start + length), end = field.indexOf(0);
  return end < 0 ? field : field.subarray(0, end);
};

export function number(block, start, length) {
  if (block[start] & 0x80) {
    if (block[start] !== 0x80) refuse("a negative or huge number");
    let value = 0;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + block[i];
    return Number.isSafeInteger(value) ? value : refuse("a huge number");
  }
  const digits = text(block, start, length).toString("latin1").trim();
  if (!/^[0-7]*$/.test(digits)) refuse("a number that is not octal");
  return parseInt(digits || "0", 8);
}

function checkSum(block) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  if (number(block, 148, 8) !== sum) refuse("a wrong header checksum");
}

// Records are "LENGTH KEY=VALUE\n", and LENGTH counts bytes.
function paxRecords(data) {
  const records = new Map();
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(32, at), length = Number(data.toString("latin1", at, space));
    const end = at + length, equals = data.indexOf(61, space);
    if (space < 0 || !Number.isInteger(length) || equals < 0 || equals >= end || end > data.length || data[end - 1] !== 10) refuse("a broken PAX record");
    records.set(data.toString("latin1", space + 1, equals), data.subarray(equals + 1, end - 1));
    at = end;
  }
  return records;
}

// Sequential reads of a file that also hash everything.
class Reader {
  buffer = Buffer.alloc(0);
  hash = crypto.createHash("sha256");
  size = 0;
  constructor(file, signal) { this.file = file; this.signal = signal; }
  get position() { return this.size - this.buffer.length; }
  async fill() {
    this.signal?.throwIfAborted();
    const chunk = Buffer.allocUnsafe(1 << 20);
    const { bytesRead } = await this.file.read(chunk, 0, chunk.length, this.size);
    if (!bytesRead) return false;
    this.size += bytesRead;
    const bytes = chunk.subarray(0, bytesRead);
    this.hash.update(bytes);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, bytes]) : bytes;
    return true;
  }
  async take(length) {
    while (this.buffer.length < length) if (!await this.fill()) refuse("an archive that ends early");
    const bytes = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return bytes;
  }
  // Up to length bytes, at least one. Empty at the end.
  async some(length) {
    if (!this.buffer.length && !await this.fill()) return this.buffer;
    return this.take(Math.min(length, this.buffer.length));
  }
}

const validText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function nameField(name) {
  if (!name.length) return {};
  try { return { name: validText.decode(name) }; } catch { return { name_raw: name.toString("base64") }; }
}

// Calls emit with each entry of the list, and onEntry with what each header
// says. Without emit, it only reads the headers.
async function split(reader, emit, onEntry) {
  const seen = new Set();
  let raw = [];
  const segment = async () => {
    const bytes = Buffer.concat(raw);
    raw = [];
    if (bytes.length) await emit?.({ type: 2, payload: bytes.toString("base64") });
  };
  let pax = new Map(), longName, longLink;
  for (;;) {
    const block = await reader.take(512);
    raw.push(block);
    if (block.every(byte => byte === 0)) {
      const next = await reader.take(512);
      if (!next.every(byte => byte === 0)) refuse("data after its end");
      raw.push(next);
      break;
    }
    checkSum(block);
    const type = String.fromCharCode(block[156] || 48);
    let size = number(block, 124, 12);
    if ("xLK".includes(type)) {
      if (size > 1 << 20) refuse("a very long header");
      const data = await reader.take(Math.ceil(size / 512) * 512);
      raw.push(data);
      if (type === "x") pax = paxRecords(data.subarray(0, size));
      if (type === "L") longName = text(data, 0, size);
      if (type === "K") longLink = text(data, 0, size);
      continue;
    }
    if (!"01234567".includes(type)) refuse(`an entry of type ${type}`);
    if ([...pax.keys()].some(key => key.startsWith("GNU.sparse"))) refuse("a sparse file");

    if (block.toString("latin1", 508) === "tar\0") refuse("the star format");
    const ustar = block.toString("latin1", 257, 263) === "ustar\0";
    const prefix = ustar ? text(block, 345, 155) : Buffer.alloc(0);
    let name = text(block, 0, 100);
    if (prefix.length) name = Buffer.concat([prefix, Buffer.from("/"), name]);
    if (longName) name = longName;
    if (pax.get("path")?.length) name = pax.get("path");
    if (pax.get("size")?.length) {
      size = Number(pax.get("size").toString("latin1"));
      if (!Number.isSafeInteger(size) || size < 0) refuse("a broken size");
    }
    const records = pax, link = longLink ?? text(block, 157, 100);
    pax = new Map();
    longName = longLink = undefined;
    const regular = type === "0" || type === "7";
    if (regular && name.at(-1) === 47) refuse("a folder that is marked as a file");
    if (!regular && size) refuse("content in an entry that has none");
    const clean = path.posix.normalize(name.toString("latin1")).replace(/(.)\/$/, "$1");
    if (seen.has(clean)) refuse("the same name twice");
    seen.add(clean);
    onEntry?.({ type, name: clean, size, block, link, records, offset: reader.position });

    await segment();
    let payload = null;
    if (size) {
      const sum = new Crc64();
      for (let left = size; left;) {
        const bytes = await reader.some(left);
        if (!bytes.length) refuse("an archive that ends early");
        if (emit) sum.update(bytes);
        left -= bytes.length;
      }
      payload = sum.digest().toString("base64");
      raw.push(await reader.take((512 - size % 512) % 512));
    }
    await emit?.({ type: 1, ...nameField(name), ...(size && { size }), payload });
  }
  await segment();
  for (let bytes; (bytes = await reader.some(1 << 20)).length;) await emit?.({ type: 2, payload: bytes.toString("base64") });
}

// Checks a layer against its digest and returns the path of its list, which is
// kept next to it. Returns null if Docker has to make the list itself. onEntry
// gets all entries, also when the list exists.
export async function layerList(layer, digest, signal, onEntry) {
  const target = layer.replace(/\.tar$/, "") + ".split.gz";
  const file = await fsp.open(layer);
  const reader = new Reader(file, signal);
  const partial = `${target}.${process.pid}.${crypto.randomUUID()}.part`;
  let result = target, out;
  try {
    if (!fs.existsSync(target)) {
      const gzip = zlib.createGzip();
      out = fs.createWriteStream(partial);
      const done = finished(gzip.pipe(out));
      done.catch(() => {});
      let position = 0;
      try {
        await split(reader, async entry => {
          if (!gzip.write(JSON.stringify({ ...entry, position: position++ }) + "\n"))
            await Promise.race([once(gzip, "drain", { signal }), done]);
        }, onEntry);
        gzip.end();
        await done;
      } catch (error) {
        gzip.destroy();
        out.destroy();
        // It may still be opening, and would make the file after it was removed below.
        if (!out.closed) await new Promise(resolve => out.once("close", resolve));
        if (!(error instanceof Unsupported)) throw error;
        result = null;
      }
    } else if (onEntry) {
      await split(reader, undefined, onEntry);
    }
    while ((await reader.some(1 << 20)).length);
    const found = "sha256:" + reader.hash.digest("hex");
    if (found !== digest) {
      // The next pull downloads it again.
      await fsp.rm(layer, { force: true });
      throw new Error(`the stored layer ${digest} is damaged. Pull again to download it`);
    }
    if (result && out) await fsp.rename(partial, target);
    return result;
  } finally {
    await file.close();
    await fsp.rm(partial, { force: true });
  }
}
