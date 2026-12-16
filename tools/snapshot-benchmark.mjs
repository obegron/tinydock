// Offline format 3 experiment. Never deserialize guest state or write snapshot files.
import path from "node:path";
import zlib from "node:zlib";
import { chunks, frames } from "../lib/snapshot/chunks.mjs";
import { block, bounded, check, digest, parseIndex } from "../lib/snapshot/format.mjs";

const dirs = process.argv.slice(2);
if (dirs.length < 2) throw new Error("Usage: node tools/snapshot-benchmark.mjs BASE NEXT [NEXT ...]");
const sizes = [block, block / 4, block / 16, block / 64];
const variants = sizes.map(chunkBytes => ({ chunkBytes, state: new Set(), memory: new Set() }));
const options = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } };
const stateChunks = new Set(), ramChunks = new Set();
function contentDefined(raw, seen, stats) {
  for (const chunk of chunks(raw)) measure(chunk, seen, chunk.length, stats);
}
const revisions = new Set();
const snapshots = [];
let baselineBytes = 0;

function measure(raw, seen, size, stats) {
  for (let offset = 0; offset < raw.length; offset += size) {
    const chunk = raw.subarray(offset, offset + size);
    const key = digest(chunk);
    stats.chunks++;
    if (seen.has(key)) {
      stats.reusedRawBytes += chunk.length;
    } else {
      seen.add(key);
      stats.newChunks++;
      stats.newBytes += zlib.zstdCompressSync(chunk, options).length;
    }
  }
}

const counters = () => ({ chunks: 0, newChunks: 0, newBytes: 0, reusedRawBytes: 0 });
for (const dir of dirs) {
  const m = parseIndex(bounded(path.join(dir, "manifest.json"), 65536));
  check(!revisions.has(m.id), "Use distinct captures, not copies of the same snapshot");
  revisions.add(m.id);
  const bytes = m.blobs[0].size + m.blobs[1].size;
  baselineBytes += bytes;
  const results = variants.map(({ chunkBytes }) => ({ chunkBytes, state: counters(), memory: counters() }));
  const rolling = counters(), rollingRam = counters();
  for (const [role, frame] of frames(dir, m)) {
    if (role === "state") contentDefined(frame, stateChunks, rolling);
    else contentDefined(frame, ramChunks, rollingRam);
    for (const [i, variant] of variants.entries()) {
      measure(frame, variant[role], variant.chunkBytes, results[i][role]);
    }
  }
  results.push({ ...results.find(r => r.chunkBytes === 262144), state: rolling, rollingState: true });
  results.push({ rollingState: true, rollingMemory: true, state: rolling, memory: rollingRam });
  for (const result of results) {
    const { memory, state } = result;
    // One binary SHA-256 and one uint32 length per reference. Exclude object overhead.
    result.indexBytes = (memory.chunks + state.chunks) * 36;
    result.incrementalBytes = memory.newBytes + state.newBytes + result.indexBytes;
  }
  snapshots.push({ name: path.basename(dir), bytes, stateBytes: m.blobs[0].size, results });
}
const summary = snapshots[0].results.map(({ chunkBytes, rollingState, rollingMemory }, i) => {
  const rows = snapshots.map(s => s.results[i]);
  const storedBytes = rows.reduce((sum, r) => sum + r.incrementalBytes, 0);
  const uniqueChunks = rows.reduce((sum, r) => sum + r.state.newChunks + r.memory.newChunks, 0);
  return { chunkBytes, rollingState, rollingMemory, uniqueChunks, storedBytes, savingsPct: +(100 * (1 - storedBytes / baselineBytes)).toFixed(2) };
});
console.log(JSON.stringify({ node: process.version, baselineBytes, summary, snapshots }, null, 2));
