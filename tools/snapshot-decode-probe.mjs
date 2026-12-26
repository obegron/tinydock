// Isolate verified decode and WASM heap population from boot, relay and SQL.
// Use only trusted local captures. Both paths deserialize V8 guest state.
import path from "node:path";
import { parseArgs } from "node:util";
import { block, compatibility, checkCompatibility, readManifest } from "../lib/snapshot/format.mjs";
import { ramDigest } from "../lib/snapshot/ram-digest.mjs";
import { openPacks } from "../lib/snapshot/pack-reader.mjs";
import { decode, decodePacked } from "../lib/snapshot/codec.mjs";
import { decodeTimings } from "../lib/snapshot/timing.mjs";

const { values, positionals } = parseArgs({
  options: { "verify-heap": { type: "boolean" } }, allowPositionals: true,
});
const [dir, pin] = positionals;
if (!dir || positionals.length > 2) {
  throw new Error("Usage: node tools/snapshot-decode-probe.mjs [--verify-heap] DIR [PACK_DIGEST]");
}
const expected = compatibility(path.resolve(process.env.TINYDOCK_DIST || "dist"));
const packed = pin !== undefined;
const manifest = packed ? openPacks(dir, pin).manifest : readManifest(dir, expected);
if (packed) checkCompatibility(manifest, { ...expected, format: 3 });

let heap;
function allocate(size) {
  heap = new Uint8Array(new WebAssembly.Memory({ initial: size / 65536 }).buffer);
  return heap;
}

const before = process.resourceUsage();
const cpu = process.cpuUsage();
const profile = decodeTimings();
const state = packed ? decodePacked(dir, pin, manifest, allocate, profile)
  : await decode(dir, manifest, allocate, profile, { zeroFrom: 0 });
const { durationMs: decodeMs, partsMs, copiedBytes, skippedBytes } = profile.finish();
const { user, system } = process.cpuUsage(cpu);
const after = process.resourceUsage();
// Decode verifies the input streams. Independently read back the destination
// after recording metrics so the extra scan doesn't affect copy timings.
if (values["verify-heap"]) {
  const hash = ramDigest(manifest.codec);
  for (let offset = 0; offset < heap.length; offset += block) {
    hash.update(heap.subarray(offset, offset + block));
  }
  if ("sha256:" + hash.digest("hex") !== manifest.memoryHash) throw new Error("Decoded heap checksum mismatch");
}
console.log(JSON.stringify({ packed, cpuMs: Math.round((user + system) / 1000), heap: state.size, peakKiB: after.maxRSS,
  userMs: Math.round(user / 1000), systemMs: Math.round(system / 1000),
  minorFaults: after.minorPageFault - before.minorPageFault, majorFaults: after.majorPageFault - before.majorPageFault,
  heapVerified: Boolean(values["verify-heap"]), decodeMs, partsMs, copiedBytes, skippedBytes }));
