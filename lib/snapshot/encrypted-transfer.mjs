// The transport index contains only ciphertext descriptors. Never give a
// native snapshot index, key or guest annotations to a remote adapter here.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, sha, validHash } from "./format.mjs";
import { checkSealedManifest, encrypt, decrypt, sealedLimits } from "./encryption.mjs";
import { transfer, writeBlob } from "./store.mjs";
import { localPath } from "./transfer.mjs";

const roles = ["manifest", "state", "memory"];
const file = (dir, role) => path.join(dir, role + ".enc");

export function parseSealedIndex(bytes) {
  check(bytes.length <= 4096, "Oversized encrypted index");
  const { format, blobs } = JSON.parse(bytes);
  check(format === "TDSEAL01" && Array.isArray(blobs) && blobs.length === roles.length,
    "Expected an encrypted snapshot index");
  for (const [i, role] of roles.entries()) {
    const blob = blobs[i];
    check(blob?.role === role && validHash(blob.digest) && Number.isSafeInteger(blob.size) &&
      blob.size > 0 && blob.size <= sealedLimits[role], "Invalid encrypted descriptor");
  }
  return { blobs };
}

async function remote(ref) {
  if (ref.startsWith("oci://")) {
    const { encryptedRegistry } = await import("./oci.mjs");
    return encryptedRegistry(ref, parseSealedIndex);
  }
  check(ref.startsWith("s3://"), "Expected an oci:// or s3:// reference");
  const { s3 } = await import("./s3.mjs");
  return s3(ref, process.env, { parse: parseSealedIndex, immutable: true });
}

function sealedSource(dir) {
  return {
    async resolve(signal) {
      const blobs = [];
      for (const role of roles) {
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of fs.createReadStream(file(dir, role), { signal })) {
          hash.update(chunk);
          size += chunk.length;
        }
        blobs.push({ role, digest: "sha256:" + hash.digest("hex"), size });
      }
      const index = Buffer.from(JSON.stringify({ format: "TDSEAL01", blobs }));
      return { index, revision: sha(index) };
    },
    read(blob, signal) { return fs.createReadStream(file(dir, blob.role), { signal }); },
  };
}

async function temporary(signal, run) {
  signal?.throwIfAborted();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-sealed-"));
  try { return await run(root); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

export async function pushEncrypted(source, target, { keyFile, signal } = {}) {
  const store = await remote(target);
  check(!store.pin, "Cannot push to a pinned reference");
  return temporary(signal, async root => {
    // Both stores need ciphertext sizes and digests before uploads start.
    const sealed = await encrypt(source, path.join(root, "export"), { keyFile, signal });
    const { revision } = await transfer(sealedSource(sealed.path), store, { parse: parseSealedIndex, signal });
    return { revision };
  });
}

export async function pullEncrypted(source, destination, { keyFile, signal } = {}) {
  const store = await remote(source);
  check(store.pin, "Encrypted pull requires a trusted reference with @sha256:digest");
  check(typeof keyFile === "string" && keyFile.length, "A key file is required");
  check(!validHash(destination), "Expected a new local directory");
  const dest = localPath(destination);
  check(!fs.lstatSync(dest, { throwIfNoEntry: false }), "Destination exists: " + dest);
  return temporary(signal, async root => {
    let descriptors;
    function parse(index) {
      const parsed = parseSealedIndex(index);
      descriptors = parsed.blobs;
      return parsed;
    }
    const sink = {
      async put(blob, bytes, signal) {
        await writeBlob(file(root, blob.role), bytes, signal);
        if (blob.role === "manifest") checkSealedManifest(root, keyFile, descriptors);
      },
      publish(index) { return sha(index); },
    };
    await transfer(store, sink, { parse, signal });
    const result = await decrypt(root, dest, { keyFile, signal });
    return { ...result, source: store.pin };
  });
}
