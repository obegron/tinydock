import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, checkCompatibility, parseIndex, readManifest, compatibility, validHash } from "./format.mjs";
import { staging, filesystem, transfer, verify } from "./store.mjs";
import { ensureCache, cachePath, cachedSnapshot } from "./cache.mjs";
import { openPacks, verifyPacks } from "./pack-reader.mjs";
import { resolveAlias } from "./aliases.mjs";

export async function pinnedSource(ref, signal, packDigest) {
  check(typeof ref === "string" && ref, "Expected a snapshot reference");
  signal?.throwIfAborted();
  if (packDigest !== undefined) {
    check(validHash(packDigest) && !validHash(ref) && !ref.startsWith("@"),
      "Expected a local pack directory and pack digest");
    const dir = localPath(ref);
    return { dir, revision: packDigest, packDigest, ...openPacks(dir, packDigest) };
  }
  if (validHash(ref)) return { dir: cachePath(ref), ...await cachedSnapshot(ref, signal) };
  if (ref.startsWith("@")) return resolveAlias(ref.slice(1), signal);
}

export function localPath(ref) {
  check(typeof ref === "string" && ref, "Expected a snapshot path");
  check(!ref.startsWith("@"), "Expected a directory, use ./ for paths starting with @");
  if (validHash(ref)) return cachePath(ref);
  if (ref.startsWith("file://")) return fileURLToPath(ref);
  check(!ref.includes("://"), "Restore requires a local snapshot or cached digest");
  return path.resolve(ref);
}

const remote = ref => /^(oci|s3):\/\//.test(ref);
const layout = ref => ref.startsWith("oci-layout://");
function directory(ref) {
  return layout(ref) ? fileURLToPath(ref.replace("oci-layout:", "file:")) : localPath(ref);
}
async function backend(ref, dir) {
  if (ref.startsWith("s3://")) return (await import("./s3.mjs")).s3(ref);
  if (remote(ref)) return (await import("./oci.mjs")).registry(ref);
  if (layout(ref)) return (await import("./oci.mjs")).layout(dir);
  return filesystem(dir);
}

async function migrate(input, output, dist) {
  // Local legacy state is trusted explicitly by this operation alone.
  const legacy = readManifest(input, compatibility(dist));
  check(legacy.format === 2, "Expected format 2");
  const { decode, encode } = await import("./codec.mjs");
  let ram;
  const state = await decode(input, legacy, size => ram = Buffer.alloc(size));
  delete state.chunks;
  delete legacy.bytes;
  const index = encode(output, legacy, state, (start, length) => ram.subarray(start, start + length));
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(index), { mode: 0o600 });
  return { id: index.id };
}

// Packed transfers use immutable blob keys only. They leave the native prefix
// and cache untouched, even when both encodings share an S3 repository.
export async function packedTransfer([action, from, to], { packDigest, packDir, base, reupload }, dist, signal) {
  const { upload, download } = await import("./packs.mjs");
  const { s3 } = await import("./s3.mjs");
  if (action === "push") {
    check(validHash(packDigest) && !validHash(from) && !packDir && !base, "Expected a local pack directory and digest");
    const dir = localPath(from);
    const store = s3(to);
    check(!store.pin, "Cannot push to a pinned reference");
    console.error("Publishing guest memory and any retained base secrets to " + to);
    return upload(dir, packDigest, store, signal, { reupload });
  }
  check(action === "pull" && !packDigest && packDir && !validHash(packDir), "Expected a new local pack directory");
  const store = s3(from);
  check(store.pin, "Packed pull requires a trusted s3:// reference with @sha256:digest");
  return download(store, store.pin, localPath(packDir), base, signal, compatibility(dist));
}

export async function storageCommand([action, from, to], dist, signal, packDigest) {
  if (action === "migrate") check(!validHash(from) && !from.startsWith("@"), "Migration requires a format 2 directory");
  const pinned = await pinnedSource(from, signal, packDigest);
  if (pinned?.packDigest) {
    check(action === "verify" || action === "inspect",
      "Packed aliases support inspect, verify, restore and test. Use the pack directory and digest for packed transfers.");
    if (action === "verify") {
      await verifyPacks(pinned, signal);
      return { revision: pinned.revision, id: pinned.manifest.id,
        rawBytes: pinned.lengths[0] + pinned.lengths[1] };
    }
  }
  const source = pinned
    ? filesystem(pinned.dir, { index: pinned.index, revision: pinned.revision })
    : await backend(from, remote(from) ? undefined : directory(from));
  if (action === "verify") {
    check(!remote(from) || source.pin, "Remote verification requires a pinned digest");
    const { index, revision } = await source.resolve(signal);
    const m = parseIndex(index);
    await verify(source, m, signal);
    return { id: m.id, revision,
      verifiedBytes: m.blobs.reduce((sum, blob) => sum + blob.size, 0) };
  }
  if (action === "inspect") {
    const { index, revision, annotations } = await source.resolve(signal);
    const m = JSON.parse(index);
    if (m.format !== 2) parseIndex(index);
    let compatibilityIssues;
    try {
      const expected = compatibility(dist);
      compatibilityIssues = Object.keys(expected).filter(k => k !== "format" && expected[k] !== m[k]);
    } catch { compatibilityIssues = ["local distribution unavailable or unsupported"]; }
    return { revision, annotations, compatibilityIssues, trust: "unverified", manifest: m };
  }
  if (action === "push") {
    check(!remote(from) && remote(to), "Push requires a local source and an oci:// or s3:// target");
    const dest = await backend(to);
    check(!dest.pin, "Cannot push to a pinned reference");
    console.error("Publishing guest memory including any secrets to " + to);
    // A streaming hash detects a changed input too late to prevent disclosure.
    // Send only the private bytes that passed validation, even for pinned aliases.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-push-"));
    try {
      const copy = filesystem(dir);
      const verified = await transfer(source, copy, { signal });
      const result = await transfer(copy, dest, { signal });
      return { ...result, source: verified.source };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  let dest, expected;
  if (action === "pull") {
    check(source.pin, "Pull requires an independently trusted remote reference with @sha256:digest");
    expected = compatibility(dist);
    ensureCache();
    dest = localPath(source.pin);
    if (fs.existsSync(dest)) {
      const { manifest: m } = await cachedSnapshot(source.pin, signal);
      checkCompatibility(m, { ...expected, format: 3 });
      await verify(filesystem(dest), m, signal);
      return { cached: true, id: m.id, path: dest };
    }
  } else {
    check(!remote(from) && !remote(to) && !validHash(to), "Use push or pull for remote references");
    dest = directory(to);
  }
  const stage = staging(dest);
  try {
    let result;
    if (action === "migrate") {
      check(!layout(from) && !layout(to), "Migration requires native directories");
      result = await migrate(directory(from), stage.dir, dist);
    } else {
      const writer = await backend(to || dest, stage.dir);
      result = await transfer(source, writer, { signal, expected });
      if (source.manifest) fs.writeFileSync(path.join(stage.dir, "source.json"), source.manifest, { mode: 0o600 });
    }
    signal.throwIfAborted();
    stage.commit();
    return { ...result, path: dest };
  } finally { stage.cleanup(); }
}
