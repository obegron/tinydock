// Experimental storage adapter. No guest deserialization or changes to format 3.
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import zlib from "node:zlib";
import { block, bounded, check, checkCompatibility, parseIndex, sha } from "./format.mjs";
import { filesystem, staging, transfer } from "./store.mjs";
import { chunks, frames } from "./chunks.mjs";
import { filename, limit, openPacks, read, table } from "./pack-reader.mjs";

const compress = data => zlib.zstdCompressSync(data, {
  params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
});
async function staged(dest, signal, run) {
  signal?.throwIfAborted();
  const stage = staging(dest);
  try {
    const result = await run(stage.dir);
    signal?.throwIfAborted();
    stage.commit();
    return result;
  } finally { stage.cleanup(); }
}

// A base is explicit and pinned. Hard links keep a revision independently readable.
function link(base, dir, key) {
  const data = read(base.dir, key);
  fs.linkSync(filename(base.dir, key), filename(dir, key));
  return data.length;
}

export function pack(source, dest, base, signal) {
  return staged(dest, signal, async dir => {
    const index = bounded(path.join(source, "manifest.json"), 65536);
    const m = parseIndex(index);
    const known = new Map(), present = new Set(), rows = [];
    if (base) {
      const previous = table(read(base.dir, base.pin), base.pin);
      for (const row of previous.rows) known.set(row[1], row);
    }
    let parts = [], pending = [], size = 0, written = 0, shared = 0;
    function flush() {
      if (!size) return;
      const data = Buffer.concat(parts, size);
      const key = sha(data);
      fs.writeFileSync(filename(dir, key), data, { flag: "wx" });
      written += size;
      present.add(key);
      for (const row of pending) row[2] = key;
      parts = [];
      pending = [];
      size = 0;
    }
    for (const [name, frame] of frames(source, m)) {
      const role = name === "memory" ? 1 : 0;
      for (const chunk of chunks(frame)) {
        const key = sha(chunk);
        const prior = known.get(key);
        if (prior) {
          const pack = prior[2];
          if (pack && !present.has(pack)) {
            shared += link(base, dir, pack);
            present.add(pack);
          }
          // Pending duplicates need the same pack digest when the buffer flushes.
          const row = [role, ...prior.slice(1)];
          if (!pack) pending.push(row);
          rows.push(row);
        } else {
          const data = compress(chunk);
          if (size + data.length > limit) flush();
          const row = [role, key, null, size, data.length, chunk.length];
          known.set(key, row);
          pending.push(row);
          rows.push(row);
          parts.push(data);
          size += data.length;
        }
      }
      await setImmediate();
      signal?.throwIfAborted();
    }
    flush();
    const bytes = Buffer.from(JSON.stringify({ version: 1, manifest: index.toString("base64"), rows }));
    const revision = sha(bytes);
    table(bytes, revision);
    fs.writeFileSync(filename(dir, revision), bytes, { flag: "wx" });
    return { id: m.id, revision, packs: present.size, tableBytes: bytes.length,
      newBytes: written + bytes.length, sharedBytes: shared };
  });
}

// Recreate the exact byte streams expected by the native transfer coordinator.
// Retain at most eight recently used packs, even if a revision spans hundreds.
export function packed(dir, pin) {
  const { index, lengths, stream } = openPacks(dir, pin);
  return {
    resolve() { return { index, revision: pin }; },
    async *read(blob, signal) {
      const role = blob.role === "memory" ? 1 : 0;
      let remaining = lengths[role], frame, pos = 0;
      for (const chunk of stream(role, signal)) {
        const raw = chunk.length;
        if (!pos) frame = Buffer.allocUnsafe(role ? Math.min(block, remaining) : remaining);
        frame.set(chunk, pos);
        pos += raw;
        remaining -= raw;
        if (pos === frame.length) {
          const bytes = compress(frame);
          if (role) {
            const prefix = Buffer.alloc(4);
            prefix.writeUInt32LE(bytes.length);
            yield prefix;
          }
          yield bytes;
          pos = 0;
        }
      }
      check(!remaining && !pos);
    },
  };
}

export function unpack(dir, pin, dest, signal) {
  return staged(dest, signal, out => transfer(packed(dir, pin), filesystem(out), { signal }));
}

// Use opaque blob reads and writes. The table is always uploaded last.
export async function upload(dir, pin, store, signal) {
  const index = read(dir, pin);
  const { packs, m } = table(index, pin);
  let bytes = 0;
  for (const digest of [...packs, pin]) {
    signal?.throwIfAborted();
    const data = digest === pin ? index : read(dir, digest);
    await store.put({ digest, size: data.length }, data, signal);
    bytes += data.length;
  }
  return { id: m.id, revision: pin, bytes, objects: packs.size + 1 };
}

export function download(store, pin, dest, base, signal, expected) {
  return staged(dest, signal, async dir => {
    let bytes = 0, objects = 0, sharedBytes = 0;
    async function get(digest) {
      const file = filename(dir, digest);
      const parts = [];
      let size = 0;
      for await (const part of await store.read({ digest }, signal)) {
        signal?.throwIfAborted();
        size += part.length;
        check(size <= limit, "Oversized pack");
        parts.push(part);
      }
      const data = Buffer.concat(parts);
      check(sha(data) === digest, "Downloaded pack digest mismatch");
      fs.writeFileSync(file, data, { flag: "wx" });
      bytes += size;
      objects++;
      return data;
    }
    const { packs, m } = table(await get(pin), pin);
    if (expected) checkCompatibility(m, { ...expected, format: 3 });
    const local = base && table(read(base.dir, base.pin), base.pin).packs;
    for (const key of packs) {
      signal?.throwIfAborted();
      if (local?.has(key)) sharedBytes += link(base, dir, key);
      else await get(key);
    }
    return { id: m.id, revision: pin, bytes, objects, sharedBytes, path: dest };
  });
}
