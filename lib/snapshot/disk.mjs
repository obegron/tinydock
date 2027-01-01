// The data disk of a snapshot: a sparse copy (disk.img) and a SHA-256 per
// 256 KiB block (disk.sums), whose own hash is in the manifest. A restore
// checks each block when the guest first reads it, so startup does not wait
// for the whole disk.
import { hash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { diskBlock, isAt } from "../disk.mjs";
import { bounded, check, openFile, sha } from "./format.mjs";

const chunk = 16 * diskBlock;
const blockHash = bytes => hash("sha256", bytes, "buffer");
const zeros = Buffer.alloc(diskBlock);
const zeroHash = blockHash(zeros);

async function fill(file, bytes, position) {
  for (let done = 0; done < bytes.length;) {
    const { bytesRead } = await file.read(bytes, done, bytes.length - done, position + done);
    check(bytesRead, "The disk image is truncated");
    done += bytesRead;
  }
}

// Calls visit(bytes, position, hashes) for each part of the disk, in order.
async function scan(file, size, signal, visit) {
  let ahead = null;
  const read = position => {
    const bytes = Buffer.allocUnsafe(Math.min(chunk, size - position));
    const done = fill(file, bytes, position).then(() => bytes);
    done.catch(() => {});
    return done;
  };
  for (let position = 0; position < size; position += chunk) {
    signal?.throwIfAborted();
    const bytes = await (ahead ?? read(position));
    // Read the next part while hashing this one.
    ahead = position + chunk < size ? read(position + chunk) : null;
    const hashes = [];
    for (let i = 0; i < bytes.length; i += diskBlock) {
      const block = bytes.subarray(i, i + diskBlock);
      hashes.push(block.length === diskBlock && block.equals(zeros) ? zeroHash : blockHash(block));
    }
    await visit(bytes, position, hashes);
  }
}

// The VM must have stopped, so the disk matches the saved memory exactly.
export async function saveDisk({ path: source, fd, size }, dir, signal) {
  const image = path.join(dir, "disk.img"), sums = [];
  let cloned = true;
  // Shares the blocks on filesystems that can, such as Btrfs, XFS and APFS.
  try { await fsp.copyFile(source, image, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE); }
  catch { cloned = false; await fsp.rm(image, { force: true }); }
  const input = await fsp.open(cloned ? image : source, "r");
  // Copies go by name, and the VM has written to an open file.
  if (!isAt(cloned ? fd : input.fd, source) || !isAt(fd, source)) { await input.close(); throw new Error(`${source} was replaced while the VM used it`); }
  let output;
  try {
    output = await fsp.open(image, cloned ? "r+" : "wx", 0o600);
    await output.chmod(0o600);
    await output.truncate(size);
    await scan(input, size, signal, async (bytes, position, hashes) => {
      sums.push(...hashes);
      if (cloned) return;
      // Leave empty blocks as holes. Write neighbours together.
      for (let i = 0; i < hashes.length;) {
        if (hashes[i] === zeroHash) { i++; continue; }
        let end = i + 1;
        while (end < hashes.length && hashes[end] !== zeroHash) end++;
        const part = bytes.subarray(i * diskBlock, end * diskBlock);
        const { bytesWritten } = await output.write(part, 0, part.length, position + i * diskBlock);
        check(bytesWritten === part.length, "Cannot write the disk copy");
        i = end;
      }
    });
    await output.sync();
  } finally {
    await input.close();
    await output?.close();
  }
  const table = Buffer.concat(sums);
  await fsp.writeFile(path.join(dir, "disk.sums"), table, { flag: "wx", mode: 0o600 });
  return { size, sums: sha(table) };
}

function table(dir, { size, sums }) {
  const length = Math.ceil(size / diskBlock) * 32;
  const bytes = bounded(path.join(dir, "disk.sums"), length, length, "Invalid snapshot disk checksums");
  check(sha(bytes) === sums, "Snapshot checksum mismatch: disk.sums");
  return bytes;
}

// A read-only disk for a restore. The caller closes fd.
export function openSavedDisk(dir, disk) {
  const sums = table(dir, disk);
  const file = path.join(dir, "disk.img");
  const { fd, size } = openFile(file);
  if (size !== disk.size) {
    fs.closeSync(fd);
    throw new Error("The snapshot's disk image has the wrong size");
  }
  return { path: file, fd, size, sums, overlay: true };
}

export async function verifyDisk(dir, disk, signal) {
  const sums = table(dir, disk);
  const { fd, size } = openFile(path.join(dir, "disk.img"));
  fs.closeSync(fd);
  check(size === disk.size, "The snapshot's disk image has the wrong size");
  const file = await fsp.open(path.join(dir, "disk.img"), "r");
  try {
    await scan(file, size, signal, (bytes, position, hashes) => {
      const at = position / diskBlock * 32;
      check(Buffer.concat(hashes).equals(sums.subarray(at, at + hashes.length * 32)), "Snapshot checksum mismatch: disk.img");
    });
  } finally { await file.close(); }
  return size;
}
