// Isolate verified decode and WASM heap population from boot, relay and SQL.
// Use only trusted local captures. Both paths deserialize V8 guest state.
import path from "node:path";
import { compatibility, checkCompatibility, readManifest } from "../lib/snapshot/format.mjs";
import { openPacks } from "../lib/snapshot/pack-reader.mjs";
import { decode, decodePacked } from "../lib/snapshot/codec.mjs";
import { decodeTimings } from "../lib/snapshot/timing.mjs";

const [dir, pin] = process.argv.slice(2);
if (!dir || process.argv.length > 4) {
  throw new Error("Usage: node tools/snapshot-decode-probe.mjs DIR [PACK_DIGEST]");
}
const expected = compatibility(path.resolve(process.env.TD_DIST || "dist"));
const packed = pin !== undefined;
const manifest = packed ? openPacks(dir, pin).manifest : readManifest(dir, expected);
if (packed) checkCompatibility(manifest, { ...expected, format: 3 });

function allocate(size) {
  return new Uint8Array(new WebAssembly.Memory({ initial: size / 65536 }).buffer);
}

const cpu = process.cpuUsage();
const profile = decodeTimings();
const state = packed ? decodePacked(dir, pin, manifest, allocate, profile)
  : await decode(dir, manifest, allocate, profile, { zeroFrom: 0 });
const { durationMs: decodeMs, partsMs, copiedBytes, skippedBytes } = profile.finish();
const { user, system } = process.cpuUsage(cpu);
console.log(JSON.stringify({ packed, cpuMs: Math.round((user + system) / 1000), heap: state.size, peakKiB: process.resourceUsage().maxRSS,
  decodeMs, partsMs, copiedBytes, skippedBytes }));
