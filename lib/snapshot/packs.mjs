// Experimental storage adapter. No guest deserialization or changes to format 3.
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import zlib from "node:zlib";
import { block, bounded, check, checkCompatibility, parseIndex, sha } from "./format.mjs";
import { filesystem, staging, transfer } from "./store.mjs";
import { chunks, frames } from "./chunks.mjs";
import { decodeChunk, filename, limit, openPacks, read, table } from "./pack-reader.mjs";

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
  fs.linkSync(filename(base.dir, key), filename(dir, key));
  return read(dir, key);
}

export function pack(source, dest, base, signal, verifiedIndex) {
  return staged(dest, signal, async dir => {
    const index = verifiedIndex ?? bounded(path.join(source, "manifest.json"), 65536);
    const m = parseIndex(index);
    const known = new Map(), inherited = new Map(), sharedRows = new Map(), rows = [];
    if (base) {
      const previous = table(read(base.dir, base.pin), base.pin);
      for (const row of previous.rows) inherited.set(row[1], row);
    }
    let created = 0, parts = [], pending = [], size = 0, written = 0, shared = 0;
    function flush() {
      if (!size) return;
      const data = Buffer.concat(parts, size);
      const key = sha(data);
      fs.writeFileSync(filename(dir, key), data, { flag: "wx", mode: 0o600 });
      written += size;
      created++;
      for (const row of pending) row[2] = key;
      parts = [];
      pending = [];
      size = 0;
    }
    for (const [name, frame] of frames(source, m)) {
      const role = name === "memory" ? 1 : 0;
      for (const chunk of chunks(frame)) {
        const key = sha(chunk);
        const prior = inherited.get(key) ?? known.get(key);
        if (prior) {
          const pack = prior[2];
          if (inherited.has(key)) {
            if (!sharedRows.has(pack)) sharedRows.set(pack, new Set());
            sharedRows.get(pack).add(prior);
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
    // A valid pack digest alone does not bind a base table's offsets to
    // chunk hashes. Check every distinct reused row before publishing.
    for (const [key, reused] of sharedRows) {
      const data = link(base, dir, key);
      shared += data.length;
      for (const row of reused) decodeChunk(data, row);
      await setImmediate();
      signal?.throwIfAborted();
    }
    const bytes = Buffer.from(JSON.stringify({ version: 1, manifest: index.toString("base64"), rows }));
    const revision = sha(bytes);
    table(bytes, revision);
    fs.writeFileSync(filename(dir, revision), bytes, { flag: "wx", mode: 0o600 });
    return { id: m.id, revision, packs: created + sharedRows.size, tableBytes: bytes.length,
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

// Check the table last, even on retries, so missing packs are repaired first.
export async function upload(dir, pin, store, signal, { reupload = false } = {}) {
  const index = read(dir, pin);
  const { packs, m } = table(index, pin);
  let bytes = 0, objects = 0, skippedBytes = 0, skippedObjects = 0;
  for (const digest of [...packs, pin]) {
    signal?.throwIfAborted();
    const data = digest === pin ? index : read(dir, digest);
    const blob = { digest, size: data.length };
    const exists = !reupload && await store.hasBlob?.(blob, signal);
    signal?.throwIfAborted();
    if (exists) {
      skippedBytes += data.length;
      skippedObjects++;
      continue;
    }
    await store.put(blob, data, signal);
    objects++;
    bytes += data.length;
  }
  return { id: m.id, revision: pin, bytes, objects, skippedBytes, skippedObjects };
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
      fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
      bytes += size;
      objects++;
      return data;
    }
    const { packs, m } = table(await get(pin), pin);
    if (expected) checkCompatibility(m, { ...expected, format: 3 });
    const local = base && table(read(base.dir, base.pin), base.pin).packs;
    for (const key of packs) {
      signal?.throwIfAborted();
      if (local?.has(key)) sharedBytes += link(base, dir, key).length;
      else await get(key);
    }
    return { id: m.id, revision: pin, bytes, objects, sharedBytes, path: dest };
  });
}
