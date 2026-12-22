import fs from "node:fs";
import path from "node:path";

import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { check, sha, bounded, openFile, portableIndex } from "./format.mjs";

export function staging(dest) {
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error("Destination exists: " + dest);
  const dir = fs.mkdtempSync(dest + ".partial-");
  let committed = false;
  return {
    dir,
    commit() {
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error("Destination exists: " + dest);
      fs.renameSync(dir, dest);
      committed = true;
    },
    cleanup() { if (!committed) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

// A source can fail before the asynchronous open completes. Wait for close
// before staging cleanup so a late-created file cannot mask the source error.
export async function writeBlob(file, bytes, signal) {
  const output = fs.createWriteStream(file, { flags: "wx", mode: 0o600 });
  const closed = new Promise(resolve => output.once("close", resolve));
  try {
    await pipeline(bytes, output, { signal });
  } finally {
    output.destroy();
    await closed;
  }
}

export async function* readBlob(file) {
  const { fd } = openFile(file);
  yield* fs.createReadStream(file, { fd, autoClose: true });
}

// A store instance is scoped to one reference. Backends receive only opaque
// streams and the portable index. They never decode guest state.
export function filesystem(dir, resolved) {
  return {
    async resolve() {
      if (resolved) return resolved;
      const index = bounded(path.join(dir, "manifest.json"), 65536);
      return { index, revision: sha(index) };
    },
    read(blob) {
      return readBlob(path.join(dir, blob.role));
    },
    put(blob, bytes, signal) {
      return writeBlob(path.join(dir, blob.role), bytes, signal);
    },
    publish(index) {
      fs.writeFileSync(path.join(dir, "manifest.json"), index, { flag: "wx", mode: 0o600 });
      return sha(index);
    },
  };
}

export async function* checked(source, blob, signal) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of source) {
    signal?.throwIfAborted();
    size += chunk.length;
    check(size <= blob.size, "Oversized " + blob.role);
    hash.update(chunk);
    yield chunk;
  }
  check(size === blob.size && "sha256:" + hash.digest("hex") === blob.digest, "Corrupt " + blob.role);
}

export async function transfer(source, dest, { signal, expected, parse = portableIndex } = {}) {
  signal?.throwIfAborted();
  const { index, revision } = await source.resolve(signal);
  const m = parse(index);
  if (expected) for (const [key, value] of Object.entries(expected)) {
    if (key !== "format") check(m[key] === value, "Incompatible snapshot: " + key);
  }
  for (const blob of m.blobs) {
    signal?.throwIfAborted();
    if (await dest.has?.(blob, signal)) continue;
    const input = await source.read(blob, signal);
    const bytes = checked(input, blob, signal);
    await dest.put(blob, bytes, signal);
  }
  signal?.throwIfAborted();
  const published = await dest.publish(index, signal);
  return { id: m.id, source: revision, revision: published };
}

export async function verify(source, manifest, signal) {
  signal?.throwIfAborted();
  for (const blob of manifest.blobs) {
    for await (const _ of checked(await source.read(blob, signal), blob, signal)) { /* drain */ }
  }
}
