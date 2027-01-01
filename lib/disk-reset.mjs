// A reset writes old blocks back to a disk. If that ends halfway (the computer's disk is full, or
// the power fails), the disk would be a mix of two times. So the blocks are first complete in a
// file beside the disk, which the next start of that disk finds and finishes.
import fs from "node:fs";
import path from "node:path";

const MAGIC = "tinydock reset 1 ", HEAD = 32;
const fileOf = disk => fs.realpathSync(disk) + ".tinydock-reset";
// Of the file system in it. Another disk can have the same path later.
function identity(fd) {
  const id = Buffer.alloc(16);
  fs.readSync(fd, id, 0, 16, 1024 + 0x68);
  return id.toString("hex");
}
function writeAll(fd, bytes, position) {
  for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done, bytes.length - done, position === undefined ? null : position + done);
}
function readAll(fd, bytes, position) {
  for (let done = 0; done < bytes.length;) {
    const got = fs.readSync(fd, bytes, done, bytes.length - done, position + done);
    if (!got) throw new Error("the notes for the reset of a disk are incomplete");
    done += got;
  }
  return bytes;
}
// The name in the folder must be there, too. Windows cannot ask for that.
function syncFolder(file) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(fd); } catch {} finally { fs.closeSync(fd); }
}

// places: [offset, length] of each block. blocks: their bytes, which can share one buffer.
export function beginReset({ path: disk, fd, size }, places, blocks) {
  const file = fileOf(disk), partial = file + ".partial";
  fs.rmSync(partial, { force: true });
  try {
    const out = fs.openSync(partial, "wx", 0o600);
    try {
      const notes = Buffer.from(JSON.stringify({ size, id: identity(fd), places }));
      writeAll(out, Buffer.from((MAGIC + notes.length).padEnd(HEAD - 1) + "\n"));
      writeAll(out, notes);
      for (const bytes of blocks) writeAll(out, bytes);
      fs.fsyncSync(out);
    } finally { fs.closeSync(out); }
    fs.renameSync(partial, file);
  } catch (error) { fs.rmSync(partial, { force: true }); throw error; }
  syncFolder(file);
  // When all of it is on the disk
  return () => fs.rmSync(file, { force: true });
}

function openNotes({ path: disk, fd, size }) {
  let notes, found;
  try { notes = fs.openSync(fileOf(disk), "r"); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  try {
    const head = readAll(notes, Buffer.alloc(HEAD), 0).toString();
    if (!head.startsWith(MAGIC)) return;
    const length = Number(head.slice(MAGIC.length)), { size: was, id, places } = JSON.parse(readAll(notes, Buffer.alloc(length), HEAD));
    if (was === size && id === identity(fd)) found = { notes, places, position: HEAD + length };
    return found;
  } finally { if (!found) fs.closeSync(notes); }
}
export function resetIsOpen(disk) {
  const open = openNotes(disk);
  if (open) fs.closeSync(open.notes);
  return !!open;
}

// For a disk that is locked. Returns whether there was something to do.
export function finishReset(disk) {
  const file = fileOf(disk.path), open = openNotes(disk);
  fs.rmSync(file + ".partial", { force: true }); // then the disk was not touched yet
  if (!open) return false;
  let { notes, places, position } = open;
  try {
    for (const [offset, length] of places) {
      writeAll(disk.fd, readAll(notes, Buffer.allocUnsafe(length), position), offset);
      position += length;
    }
    fs.fsyncSync(disk.fd);
  } finally { fs.closeSync(notes); }
  fs.rmSync(file, { force: true });
  return true;
}
