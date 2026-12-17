// Snapshot digests check integrity. Trust must come from outside the artifact.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const digest = data => createHash("sha256").update(data).digest("hex");

// Exact glue and WASM builds supported by the JSLinux adapter.
export const emulator = [
    ["x86_64emu-wasm.js", "b9e33d974608283d6f00ce9459b2320bfccf3cd553ccded098bffeda5061429e"],
    ["x86_64emu-wasm.wasm", "2f41a743733d8369e53dbe068b243d91dc7136183e325e62cd6d1e895824e65b"],
];

// Reuse one buffer across the image. Some guest binaries are tens of MiB.
export function fileDigest(file, buffer) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    let n;
    while ((n = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

export function compatibility(dist) {
  if (!fs.existsSync(dist)) {
    throw new Error(`No VM image at ${dist}. Run tinydock once to cache the image or pass --dist DIR.`);
  }
  const buffer = Buffer.allocUnsafe(1 << 20);
  for (const [file, hash] of emulator) {
    if (fileDigest(path.join(dist, file), buffer) !== hash) {
      throw new Error(`Unsupported emulator build (${file})`);
    }
  }
  const image = createHash("sha256");
  const files = fs.readdirSync(path.join(dist, "rootfs/files")).sort();
  for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", ...files.map(f => "rootfs/files/" + f)]) {
    image.update(JSON.stringify([name, fileDigest(path.join(dist, name), buffer)]));
  }
  return { format: 2, node: process.version, arch: process.arch, platform: process.platform,
    emulator: digest(JSON.stringify(emulator)), image: image.digest("hex") };
}

export function checkCompatibility(manifest, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== value) throw new Error(`Incompatible snapshot: ${key} differs`);
  }
}

// Warm connections recorded at capture (lib/snapshot/warm.mjs).
export const MAX_WARM = 8;

export function checkWarmManifest(warm) {
  if (warm === undefined) return;
  check(Array.isArray(warm) && warm.length <= MAX_WARM, "Invalid warm connections");
  for (const w of warm) {
    check(w && typeof w === "object", "Invalid warm connections");
    check([w.port, w.target].every(p => Number.isInteger(p) && p > 0 && p < 65536), "Invalid warm connections");
    check(typeof w.container === "string" && /^[0-9a-f]{64}$/.test(w.container), "Invalid warm connections");
  }
}

export function readManifest(dir, expected) {
  const bytes = bounded(path.join(dir, "manifest.json"), 65536);
  const manifest = JSON.parse(bytes);
  if (manifest.format === 3) {
    parseIndex(bytes);
    expected = { ...expected, format: 3 };
  }
  checkCompatibility(manifest, expected);
  if (manifest.format === 3) return manifest;
  if (typeof manifest.docker !== "boolean" || !/^[0-9a-f]{64}$/.test(manifest.stateHash)) {
    throw new Error("Invalid snapshot manifest");
  }
  checkWarmManifest(manifest.warm);
  return manifest;
}

export function verifiedFile(file, expected, limit = 512 << 20, profile) {
  profile?.start("read");
  const data = bounded(file, limit);
  profile?.start("storedHash");
  if (digest(data) !== expected) throw new Error(`Snapshot checksum mismatch: ${path.basename(file)}`);
  return data;
}

// Bound reads on the opened file, including when a path changes after lookup.
export function openFile(file) {
  check(fs.lstatSync(file).isFile(), "Expected a regular file");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile(), "Expected a regular file");
    return { fd, size: stat.size };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function readExact(fd, size, bytes = Buffer.allocUnsafeSlow(size)) {
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, bytes, pos, size - pos);
    check(n > 0, "Truncated file");
    pos += n;
  }
  return bytes;
}

export function checkEnd(fd) {
  check(fs.readSync(fd, Buffer.alloc(1)) === 0, "Unexpected trailing bytes");
}

export function bounded(file, limit, min = 0, message = "Invalid snapshot file size or type") {
  const { fd, size } = openFile(file);
  let bytes;
  try {
    check(size >= min && size <= limit, message);
    bytes = Buffer.allocUnsafeSlow(size);
    readExact(fd, size, bytes);
    checkEnd(fd);
    return bytes;
  } catch (error) {
    bytes?.fill(0);
    throw error;
  } finally { fs.closeSync(fd); }
}

export const block = 4 << 20;
export const maxState = 512 << 20;
export const sha = data => "sha256:" + digest(data);
export const validHash = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
export const abi = "jslinux-x86_64-wasm-v1";

export function check(value, message = "Invalid snapshot") {
  if (!value) throw new Error(message);
}

export function identity(m) {
  // Fixed field order. Storage encoding and descriptive metadata are excluded.
  return sha(JSON.stringify([m.abi, m.node, m.platform, m.arch, m.emulator, m.image,
    m.docker, m.ip, m.heap, m.stateHash, m.memoryHash]));
}

export function parseIndex(bytes) {
  check(bytes.length <= 65536);
  const m = JSON.parse(bytes);
  check(m.format === 3 && m.abi === abi && m.codec === "v8-zstd-v1", "Unsupported snapshot format or ABI");
  check([m.node, m.arch, m.platform, m.ip].every(x => typeof x === "string" && x.length <= 128));
  check([m.image, m.emulator].every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)));
  check(m.title === undefined || (typeof m.title === "string" && m.title.length <= 256));
  check(m.mem === undefined || (Number.isInteger(m.mem) && m.mem > 0 && m.mem <= 1792));
  check(m.stateBytes === undefined || (Number.isSafeInteger(m.stateBytes) && m.stateBytes > 0 && m.stateBytes <= maxState));
  if (m.emulatorFiles !== undefined) check(digest(JSON.stringify(m.emulatorFiles)) === m.emulator);
  if (m.guest !== undefined) check(m.guest === "linux/amd64");
  checkWarmManifest(m.warm);
  check(typeof m.docker === "boolean" && (!m.docker || /^10\.0\.2\.\d{1,3}$/.test(m.ip)));
  check(Number.isSafeInteger(m.heap) && m.heap > 0 && m.heap <= 2 ** 31 && m.heap % 65536 === 0);
  check(validHash(m.stateHash) && validHash(m.memoryHash) && identity(m) === m.id, "Snapshot identity mismatch");
  check(Array.isArray(m.blobs) && m.blobs.length === 2);
  for (const [i,b] of m.blobs.entries()) {
    check(b.role === ["state","memory"][i] && validHash(b.digest));
    check(Number.isSafeInteger(b.size) && b.size > 0 && b.size <= (i ? m.heap + (64 << 20) : maxState));
  }
  return m;
}
