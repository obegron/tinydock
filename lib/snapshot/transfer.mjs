import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { check, parseIndex, readManifest, compatibility, validHash } from "./format.mjs";
import { staging, filesystem, transfer, verify } from "./store.mjs";

const cache = path.join(os.homedir(), ".cache", "tinydock", "snapshots");
export function localPath(ref) {
  if (validHash(ref)) return path.join(cache, ref.slice(7));
  if (ref.startsWith("file://")) return fileURLToPath(ref);
  check(!ref.includes("://"), "Restore requires a local snapshot or cached digest");
  return path.resolve(ref);
}

export async function checkCachedReference(ref, signal) {
  const { verifyCache } = await import("./oci.mjs");
  signal?.throwIfAborted();
  await verifyCache(localPath(ref), ref);
}

const remote = ref => ref.startsWith("oci://");
const layout = ref => ref.startsWith("oci-layout://");
function directory(ref) {
  return layout(ref) ? fileURLToPath(ref.replace("oci-layout:", "file:")) : localPath(ref);
}
async function backend(ref, dir) {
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
  const state = decode(input, legacy, size => ram = Buffer.alloc(size));
  delete state.chunks;
  delete legacy.bytes;
  const index = encode(output, legacy, state, (start, length) => ram.subarray(start, start + length));
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(index));
  return { id: index.id };
}

export async function storageCommand([action, from, to], dist, signal) {
  if (validHash(from)) await checkCachedReference(from, signal);
  const source = await backend(from, remote(from) ? undefined : directory(from));
  if (action === "verify") {
    check(!remote(from) || source.pin, "Registry verification requires a pinned digest");
    const { index, revision } = await source.resolve(signal);
    const m = parseIndex(index);
    await verify(source, m, signal);
    return { id: m.id, revision: validHash(from) ? from : revision,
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
    check(!remote(from) && remote(to), "Push requires a local source and an oci:// target");
    const dest = await backend(to);
    check(dest.tag, "Push requires a tag");
    console.error("Publishing guest memory including any secrets to " + to);
    return transfer(source, dest, { signal });
  }
  let dest, expected;
  if (action === "pull") {
    check(source.pin, "Pull requires an independently trusted oci:// repository@sha256:digest");
    expected = compatibility(dist);
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    dest = localPath(source.pin);
    if (fs.existsSync(dest)) {
      const m = readManifest(dest, expected);
      await checkCachedReference(source.pin, signal);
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
      if (source.pin) fs.writeFileSync(path.join(stage.dir, "source.json"), source.manifest);
    }
    signal.throwIfAborted();
    stage.commit();
    return { ...result, path: dest };
  } finally { stage.cleanup(); }
}
