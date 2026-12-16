// Experimental offline transport for the exact bytes of a format 3 snapshot.
// Each export has a fresh key. Never resume or append to an existing export.
import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { check, maxState, parseIndex, sha, validHash } from "./format.mjs";
import { filesystem, staging, transfer, writeBlob } from "./store.mjs";
import { localPath, pinnedSource } from "./transfer.mjs";

const magic = Buffer.from("TDSEAL01");
const saltSize = 32, headerSize = magic.length + saltSize;
const recordSize = 1 << 20, tagSize = 16;
const roles = { state: 1, memory: 2 };
const payloadSize = size => size + Math.ceil(size / recordSize) * tagSize;
export const sealedLimits = {
  manifest: headerSize + tagSize + 65536,
  state: payloadSize(maxState),
  memory: payloadSize(2 ** 31 + (64 << 20)),
};

// Bound reads on the opened file, including when a path changes after lookup.
function openFile(file) {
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

function readExact(fd, size) {
  const bytes = Buffer.allocUnsafeSlow(size);
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, bytes, pos, size - pos);
    check(n > 0, "Truncated file");
    pos += n;
  }
  return bytes;
}

function end(fd) {
  check(fs.readSync(fd, Buffer.alloc(1)) === 0, "Unexpected trailing bytes");
}

function readSmall(file, min, max, message) {
  const { fd, size } = openFile(file);
  try {
    check(size >= min && size <= max, message);
    const bytes = readExact(fd, size);
    end(fd);
    return bytes;
  } finally { fs.closeSync(fd); }
}

export async function generateKey(keyFile) {
  check(typeof keyFile === "string" && keyFile.length, "A new key file path is required");
  const key = randomBytes(32);
  try { fs.writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 }); }
  finally { key.fill(0); }
}

function derive(keyFile, header, previous) {
  check(typeof keyFile === "string" && keyFile.length, "A key file is required");
  const key = readSmall(keyFile, 32, 32, "Expected a raw 32-byte snapshot key");
  try {
    const expand = h => Buffer.from(hkdfSync("sha256", key, h.subarray(magic.length),
      "tinydock/snapshot/TDSEAL01/aes-256-gcm", 32));
    if (previous) {
      // Compare under the same salt so a copied key file cannot pass as a new key.
      const candidate = expand(previous.header);
      try { check(!timingSafeEqual(candidate, previous.key), "Rotation requires a different key"); }
      finally { candidate.fill(0); }
    }
    return expand(header);
  } finally { key.fill(0); }
}

function record(key, header, role, number, bytes, decrypt) {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(role);
  nonce.writeBigUInt64BE(BigInt(number), 4);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length - (decrypt ? tagSize : 0));
  const aad = Buffer.concat([header, nonce, length]);
  const cipher = (decrypt ? createDecipheriv : createCipheriv)("aes-256-gcm", key, nonce, { authTagLength: tagSize });
  cipher.setAAD(aad);
  if (decrypt) {
    cipher.setAuthTag(bytes.subarray(-tagSize));
    const plaintext = cipher.update(bytes.subarray(0, -tagSize));
    try { cipher.final(); }
    catch {
      plaintext.fill(0);
      throw new Error("Snapshot authentication failed");
    }
    return plaintext;
  }
  const encrypted = cipher.update(bytes);
  cipher.final();
  return Buffer.concat([encrypted, cipher.getAuthTag()]);
}

function encryptedWriter(dir, key, header) {
  async function* encryptRecords(blob, bytes) {
    const buffer = Buffer.allocUnsafeSlow(recordSize);
    let used = 0, number = 0;
    try {
      for await (const chunk of bytes) {
        for (let offset = 0; offset < chunk.length;) {
          const n = Math.min(chunk.length - offset, recordSize - used);
          buffer.set(chunk.subarray(offset, offset + n), used);
          used += n;
          offset += n;
          if (used === recordSize) {
            yield record(key, header, roles[blob.role], number++, buffer, false);
            used = 0;
          }
        }
      }
      if (used) yield record(key, header, roles[blob.role], number, buffer.subarray(0, used), false);
    } finally { buffer.fill(0); }
  }
  return {
    put(blob, bytes, signal) {
      return writeBlob(path.join(dir, blob.role + ".enc"), encryptRecords(blob, bytes), signal);
    },
    publish(index) {
      const envelope = Buffer.concat([header, record(key, header, 0, 0, index, false)]);
      fs.writeFileSync(path.join(dir, "manifest.enc"), envelope, { flag: "wx", mode: 0o600 });
      return sha(envelope);
    },
  };
}

function openManifest(key, header, envelope) {
  const index = record(key, header, 0, 0, envelope.subarray(headerSize), true);
  return { index, revision: sha(envelope) };
}

function encryptedReader(dir, key, header, envelope) {
  return {
    resolve() { return openManifest(key, header, envelope); },
    async *read(blob, signal) {
      const { fd, size } = openFile(path.join(dir, blob.role + ".enc"));
      try {
        // transfer() parsed the authenticated manifest before calling read().
        const count = Math.ceil(blob.size / recordSize);
        check(size === payloadSize(blob.size), "Invalid encrypted payload size");
        for (let i = 0; i < count; i++) {
          signal?.throwIfAborted();
          const n = Math.min(recordSize, blob.size - i * recordSize);
          yield record(key, header, roles[blob.role], i, readExact(fd, n + tagSize), true);
        }
        end(fd);
      } finally { fs.closeSync(fd); }
    },
  };
}

async function publish(destination, keyFile, header, signal, run) {
  check(!validHash(destination), "Expected a new local directory");
  const dest = localPath(destination);
  const stage = staging(dest);
  let key;
  try {
    key = derive(keyFile, header);
    const result = await run(stage.dir, key);
    signal?.throwIfAborted();
    stage.commit();
    return { path: dest, revision: result.revision };
  } finally {
    key?.fill(0);
    stage.cleanup();
  }
}

export async function encrypt(ref, destination, { keyFile, signal } = {}) {
  const pinned = await pinnedSource(ref, signal);
  check(!pinned?.packDigest, "Encryption requires a native format 3 snapshot");
  const source = filesystem(pinned?.dir ?? localPath(ref), pinned);
  const header = Buffer.concat([magic, randomBytes(saltSize)]);
  return publish(destination, keyFile, header, signal, (dir, key) =>
    transfer(source, encryptedWriter(dir, key, header), { signal }));
}

function readEnvelope(dir) {
  const envelope = readSmall(path.join(dir, "manifest.enc"), headerSize + tagSize + 1,
    sealedLimits.manifest, "Invalid encrypted manifest size");
  return { header: envelopeHeader(envelope), envelope };
}

function envelopeHeader(envelope) {
  check(envelope.length > headerSize + tagSize && envelope.length <= sealedLimits.manifest,
    "Invalid encrypted manifest size");
  const header = envelope.subarray(0, headerSize);
  check(header.subarray(0, magic.length).equals(magic), "Unsupported encrypted snapshot");
  return header;
}

// Transport chunks can split a tag or span multiple records. Only release
// authenticated records, and drain to EOF so the outer digest is checked too.
async function* decryptRecords(bytes, blob, key, header, signal) {
  const buffer = Buffer.allocUnsafeSlow(Math.min(recordSize, blob.size) + tagSize);
  let remaining = blob.size, used = 0, number = 0;
  for await (const chunk of bytes) {
    for (let offset = 0; offset < chunk.length;) {
      signal?.throwIfAborted();
      check(remaining > 0, "Unexpected trailing bytes");
      const size = Math.min(recordSize, remaining);
      const n = Math.min(chunk.length - offset, size + tagSize - used);
      buffer.set(chunk.subarray(offset, offset + n), used);
      offset += n;
      used += n;
      if (used === size + tagSize) {
        yield record(key, header, roles[blob.role], number++, buffer.subarray(0, used), true);
        remaining -= size;
        used = 0;
      }
    }
  }
  check(remaining === 0, "Truncated encrypted payload");
}

export async function decryptStream(envelope, descriptors, read, destination, { keyFile, signal }) {
  const header = envelopeHeader(envelope);
  return publish(destination, keyFile, header, signal, (dir, key) => {
    const payloads = new Map(descriptors.map(d => [d.role, d]));
    function parse(index) {
      const manifest = parseIndex(index);
      for (const blob of manifest.blobs) {
        check(payloads.get(blob.role).size === payloadSize(blob.size), "Encrypted payload size mismatch");
      }
      return manifest;
    }
    const source = {
      resolve() { return openManifest(key, header, envelope); },
      read(blob) {
        return decryptRecords(read(payloads.get(blob.role)), blob, key, header, signal);
      },
    };
    return transfer(source, filesystem(dir), { parse, signal });
  });
}

function pinnedEnvelope(source, digest) {
  check(!validHash(source), "Expected a local encrypted directory");
  const dir = localPath(source);
  const { header, envelope } = readEnvelope(dir);
  check(digest === undefined || (validHash(digest) && sha(envelope) === digest), "Encrypted revision mismatch");
  return { dir, header, envelope };
}

export async function decrypt(source, destination, { keyFile, digest, signal } = {}) {
  signal?.throwIfAborted();
  const { dir, header, envelope } = pinnedEnvelope(source, digest);
  return publish(destination, keyFile, header, signal, (out, key) =>
    transfer(encryptedReader(dir, key, header, envelope), filesystem(out), { signal }));
}

export async function rekey(source, destination, { keyFile, newKeyFile, digest, signal } = {}) {
  signal?.throwIfAborted();
  check(typeof newKeyFile === "string" && newKeyFile.length, "A new key file is required");
  const { dir, header, envelope } = pinnedEnvelope(source, digest);
  return publish(destination, keyFile, header, signal, async (out, key) => {
    const next = Buffer.concat([magic, randomBytes(saltSize)]);
    const newKey = derive(newKeyFile, next, { key, header });
    try {
      return await transfer(encryptedReader(dir, key, header, envelope),
        encryptedWriter(out, newKey, next), { signal });
    } finally { newKey.fill(0); }
  });
}
