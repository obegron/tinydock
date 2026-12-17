import { ramDigest } from "./ram-digest.mjs";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { block, bounded, check, checkEnd, openFile, maxState, sha } from "./format.mjs";

// A rolling Gear hash realigns boundaries after insertions in serialized state.
// For rolling RAM, reset at existing frame boundaries so frames stay independent.
const gear = Int32Array.from({ length: 256 }, (_, i) => createHash("sha256").update(Buffer.of(i)).digest().readInt32LE());
export function* chunks(raw) {
  for (let start = 0; start < raw.length;) {
    const max = Math.min(start + 1048576, raw.length);
    let end = Math.min(start + 65536, max);
    // Each shift discards one bit. Only the last 17 bytes can influence the
    // low 17 bits at the first possible cut. Keep arithmetic in signed int32.
    let hash = 0;
    for (let i = Math.max(start, end - 17); i < end; i++) hash = ((hash << 1) + gear[raw[i]]) | 0;
    while (end < max && (hash & 0x1ffff)) hash = ((hash << 1) + gear[raw[end++]]) | 0;
    yield raw.subarray(start, end);
    start = end;
  }
}

export function* frames(dir, m) {
  const [state, memory] = m.blobs;
  const stateBytes = bounded(path.join(dir, "state"), state.size);
  check(stateBytes.length === state.size && sha(stateBytes) === state.digest);
  const raw = zlib.zstdDecompressSync(stateBytes, { maxOutputLength: maxState });
  check(sha(raw) === m.stateHash);
  yield ["state", raw];
  const packed = createHash("sha256"), unpacked = ramDigest(m.codec);
  const file = path.join(dir, "memory");
  const { fd, size } = openFile(file);
  function read(length) {
    const buf = Buffer.allocUnsafe(length);
    check(fs.readSync(fd, buf) === length, "Truncated memory");
    packed.update(buf);
    return buf;
  }
  try {
    check(size === memory.size);
    for (let pos = 0; pos < m.heap; pos += block) {
      const length = read(4).readUInt32LE();
      check(length > 0 && length <= block + 65536);
      const bytes = zlib.zstdDecompressSync(read(length), { maxOutputLength: block });
      check(bytes.length === Math.min(block, m.heap - pos));
      unpacked.update(bytes);
      yield ["memory", bytes];
    }
    checkEnd(fd);
    check("sha256:" + packed.digest("hex") === memory.digest);
    check("sha256:" + unpacked.digest("hex") === m.memoryHash);
  } finally { fs.closeSync(fd); }
}
