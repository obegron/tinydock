import { ramDigest } from "./ram-digest.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import zlib from "node:zlib";
import { block, bounded, check, maxState, parseIndex, sha, validHash } from "./format.mjs";

export const limit = 8 << 20;
export const filename = (dir, key) => {
  check(validHash(key), "Invalid pack digest");
  return path.join(dir, key.slice(7));
};
export function read(dir, key, profile) {
  profile?.start("read");
  const data = bounded(filename(dir, key), limit);
  profile?.start("storedHash");
  check(sha(data) === key, "Corrupt pack or reference table");
  return data;
}

export function table(bytes, pin) {
  check(validHash(pin) && sha(bytes) === pin && bytes.length <= limit, "Reference table digest mismatch");
  const { version, manifest, rows } = JSON.parse(bytes);
  check(version === 1 && typeof manifest === "string" && Array.isArray(rows) && rows.length <= 42000);
  const index = Buffer.from(manifest, "base64");
  const m = parseIndex(index);
  const packs = new Set();
  const lengths = [0, 0];
  for (const [role, key, pack, offset, size, raw] of rows) {
    check(role === 0 || (role === 1 && lengths[0] > 0));
    check(role === 1 || !lengths[1]);
    check(validHash(key) && validHash(pack));
    check([offset, size, raw].every(Number.isSafeInteger) && offset >= 0 && size > 0 && offset + size <= limit);
    check(raw > 0 && raw <= 1048576);
    if (role) check((lengths[1] % block) + raw <= block);
    lengths[role] += raw;
    packs.add(pack);
  }
  check(lengths[0] > 0 && lengths[0] <= maxState && (!m.stateBytes || lengths[0] === m.stateBytes));
  check(lengths[1] === m.heap && packs.size <= 1024);
  return { rows, packs, index, m, lengths };
}

export function decodeChunk(data, [role, key, , offset, size, raw], profile) {
  check(offset + size <= data.length);
  // Avoid joining many small output buffers. Node requires at least 64 bytes.
  profile?.start(role ? "ramDecompress" : "stateDecompress");
  const bytes = zlib.zstdDecompressSync(data.subarray(offset, offset + size), {
    maxOutputLength: raw, chunkSize: Math.max(64, raw + 1),
  });
  profile?.start("chunkHash");
  check(bytes.length === raw && sha(bytes) === key, "Corrupt chunk");
  return bytes;
}

// The worker consumes streams synchronously. CLI verification yields between
// blocks so interrupt handlers can cancel a long verification.
export async function verifyPacks(packed, signal) {
  let processed = 0;
  for (const role of [0, 1]) {
    for (const chunk of packed.stream(role, signal)) {
      processed += chunk.length;
      if (processed >= block) {
        await setImmediate();
        signal?.throwIfAborted();
        processed = 0;
      }
    }
  }
  signal?.throwIfAborted();
}

// A pinned local table is the only authority for pack names and ordering.
// Keep at most eight compressed packs and eight recently decoded chunks.
export function openPacks(dir, pin, profile) {
  const bytes = read(dir, pin, profile);
  profile?.start("other");
  const { index, m, rows, lengths } = table(bytes, pin);
  const packs = new Map(), decoded = new Map();
  function recent(cache, key, load) {
    const value = cache.get(key) ?? load();
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    return value;
  }
  function* stream(role, signal) {
    const hash = role ? ramDigest(m.codec) : createHash("sha256");
    for (const row of rows) {
      const [kind, key, pack, offset, size, raw] = row;
      if (kind !== role) continue;
      signal?.throwIfAborted();
      const chunk = recent(decoded, [pack, offset, size, raw, key].join("/"), () => {
        const data = recent(packs, pack, () => read(dir, pack, profile));
        return decodeChunk(data, row, profile);
      });
      profile?.start(role ? "ramHash" : "stateHash");
      hash.update(chunk);
      yield chunk;
    }
    check("sha256:" + hash.digest("hex") === (role ? m.memoryHash : m.stateHash),
      role ? "RAM checksum mismatch" : "State checksum mismatch");
  }
  return { index, manifest: m, lengths, stream };
}
