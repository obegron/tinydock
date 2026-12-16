import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { bounded, check, parseIndex, sha, validHash } from "./format.mjs";

export const cache = path.join(os.homedir(), ".cache", "tinydock", "snapshots");
const files = new Set(["manifest.json", "state", "memory", "source.json"]);

export function cachePath(ref) {
  check(validHash(ref), "Expected a full cached sha256: digest");
  return path.join(cache, ref.slice(7));
}

function checkDirectory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  check(stat?.isDirectory(), "Missing or unsafe snapshot cache directory: " + dir);
}

export function ensureCache() {
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  checkDirectory(cache);
}

// Keep the exact authenticated bytes through restore, transfer and packing.
// Reopening manifest.json after verifying its pin would allow a substitution.
export async function cachedSnapshot(ref, signal) {
  signal?.throwIfAborted();
  const dir = cachePath(ref);
  checkDirectory(cache);
  checkDirectory(dir);
  const index = bounded(path.join(dir, "manifest.json"), 65536);
  if (sha(index) !== ref) {
    check(fs.existsSync(path.join(dir, "source.json")), "Cached index digest mismatch");
    const { verifyCache } = await import("./oci.mjs");
    await verifyCache(dir, ref, index);
  }
  return { index, manifest: parseIndex(index), revision: ref };
}

function measure(dir) {
  checkDirectory(dir);
  const sizes = new Map();
  let bytes = 0, diskBytes = 0;
  for (const name of fs.readdirSync(dir)) {
    const stat = fs.lstatSync(path.join(dir, name));
    check(files.has(name) && stat.isFile(), "Unexpected snapshot cache file: " + name);
    sizes.set(name, stat.size);
    bytes += stat.size;
    diskBytes += stat.blocks * 512;
  }
  return { sizes, bytes, diskBytes };
}

function remove(ref) {
  const dir = cachePath(ref);
  checkDirectory(cache);
  const { sizes, bytes, diskBytes } = measure(dir);
  check(sizes.has("manifest.json"), "Missing snapshot manifest");
  // Detach the entry first so another pull cannot replace files during deletion.
  const temp = fs.mkdtempSync(path.join(cache, ".removing-"));
  const detached = path.join(temp, "entry");
  try {
    fs.renameSync(dir, detached);
  } catch (error) {
    fs.rmdirSync(temp);
    throw error;
  }
  checkDirectory(detached);
  for (const name of sizes.keys()) fs.unlinkSync(path.join(detached, name));
  fs.rmdirSync(detached);
  fs.rmdirSync(temp);
  return { removed: ref, bytes, diskBytes };
}

export async function cacheCommand(action, ref, signal) {
  signal?.throwIfAborted();
  if (action === "rm") return remove(ref);
  check(action === "ls" || action === "du", "Expected cache ls, du or rm");
  const totals = { path: cache, count: 0, bytes: 0, diskBytes: 0, issues: 0 };
  const entries = [];
  if (fs.lstatSync(cache, { throwIfNoEntry: false })) {
    checkDirectory(cache);
    for (const name of fs.readdirSync(cache).sort()) {
      const revision = "sha256:" + name;
      if (!validHash(revision)) continue;
      signal?.throwIfAborted();
      const entry = { revision };
      try {
        const { sizes, bytes, diskBytes } = measure(cachePath(revision));
        Object.assign(entry, { bytes, diskBytes });
        totals.bytes += bytes;
        totals.diskBytes += diskBytes;
        const { manifest: m } = await cachedSnapshot(revision, signal);
        Object.assign(entry, { id: m.id, title: m.title, docker: m.docker });
        for (const blob of m.blobs) {
          check(sizes.get(blob.role) === blob.size, "Missing or wrong size: " + blob.role);
        }
      } catch (error) {
        signal?.throwIfAborted();
        entry.issue = error.message;
        totals.issues++;
      }
      entries.push(entry);
    }
  }
  totals.count = entries.length;
  return action === "ls" ? { ...totals, entries } : totals;
}
