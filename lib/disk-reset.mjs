// A reset writes old blocks back to a disk. If that ends halfway (the computer's disk is full, or
// the power fails), the disk would be a mix of two times. So the blocks are first complete in a
// file beside the disk, the notes. Then a mark in the disk itself names them, in its first sector,
// which ext4 leaves to boot loaders. Whoever opens the disk finds the mark, under each of its names,
// and finishes the reset. A copy from before has no mark, so old notes never change it.
// The disks of a cluster go back together or not at all: their marks count only when there is a
// record, one small file for all of them, until a disk has begun.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAGIC = "tinydock reset 2 ", HEAD = 32, SECTOR = 512;
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, BESIDE = ".tinydock-reset-";

const inode = fd => String(fs.fstatSync(fd, { bigint: true }).ino);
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
// A new file's name must be on the disk, too. Windows and some network folders cannot ask for that.
function syncFolder(file) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(fd); } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(error.code)) throw error;
  } finally { fs.closeSync(fd); }
}
// Writes a file that nobody has yet. Leaves nothing when that fails.
function create(file, write) {
  const fd = fs.openSync(file, "wx+", 0o600);
  try {
    write(fd);
    fs.fsyncSync(fd);
    syncFolder(file);
    return fd;
  } catch (error) { fs.closeSync(fd); fs.rmSync(file, { force: true }); throw error; }
}

function readMark(fd) {
  const sector = Buffer.alloc(SECTOR);
  fs.readSync(fd, sector, 0, SECTOR, 0);
  const text = sector.toString();
  if (text.startsWith(MAGIC)) return JSON.parse(text.slice(MAGIC.length, text.indexOf("\0")));
}
function readNotes(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = readAll(fd, Buffer.alloc(HEAD), 0).toString();
    if (!head.startsWith(MAGIC)) throw new Error(`${file} has no notes for a reset`);
    const length = Number(head.slice(MAGIC.length)), notes = JSON.parse(readAll(fd, Buffer.alloc(length), HEAD));
    return { file, fd, position: HEAD + length, ...notes };
  } catch (error) { fs.closeSync(fd); throw error; }
}

// For a disk that is locked, while no VM writes to it.
export class DiskReset {
  // going: the disk has begun to change. Else only the mark is there, or not even that.
  constructor(disk, notes, going) { Object.assign(this, { disk, notes, going }); }

  // places: [offset, length] of each block. blocks: their bytes, which can share one buffer.
  // record: see commitReset. Nothing in the disk changes before mark().
  static prepare(disk, places, blocks, record) {
    const { fd, size } = disk, id = randomUUID(), file = fs.realpathSync(disk.path) + BESIDE + id;
    const notes = { id, size, inode: inode(fd), places, record: record && path.resolve(record), sector: readAll(fd, Buffer.alloc(SECTOR), 0).toString("base64") };
    const text = Buffer.from(JSON.stringify(notes));
    const out = create(file, out => {
      writeAll(out, Buffer.from((MAGIC + text.length).padEnd(HEAD - 1) + "\n"));
      writeAll(out, text);
      for (const bytes of blocks) writeAll(out, bytes);
    });
    return new DiskReset(disk, { file, fd: out, position: HEAD + text.length, ...notes }, false);
  }

  // Of a reset that was interrupted, or undefined
  static find(disk) {
    const mark = readMark(disk.fd);
    if (!mark) return;
    // The folder can have another name now. A long one is not in the mark.
    const beside = path.join(path.dirname(fs.realpathSync(disk.path)), path.basename(mark.notes));
    for (const file of new Set([beside, mark.notes])) {
      if (!path.isAbsolute(file)) continue;
      let notes;
      try { notes = readNotes(file); } catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") continue; throw error; }
      if (notes.id === mark.id && notes.size === disk.size) return new DiskReset(disk, notes, mark.going);
      fs.closeSync(notes.fd);
    }
    throw new Error(`${disk.path} is halfway back to a checkpoint, and the rest is in ${mark.notes}, which is missing`);
  }

  mark(going = !this.notes.record) {
    const { file, id } = this.notes, sector = Buffer.alloc(SECTOR);
    const text = notes => MAGIC + JSON.stringify({ id, going, notes }), long = Buffer.byteLength(text(file)) >= SECTOR;
    sector.write(text(long ? path.basename(file) : file));
    writeAll(this.disk.fd, sector, 0);
    fs.fsyncSync(this.disk.fd);
    this.going = going;
  }

  // Whether the other disks of the cluster go back, too
  get decided() {
    const { record } = this.notes;
    if (this.going || !record) return true;
    const beside = path.join(path.dirname(fs.realpathSync(this.disk.path)), path.basename(record));
    return [beside, record].some(file => fs.statSync(file, { throwIfNoEntry: false }));
  }

  // The sector with the mark comes last, when all others are on the disk.
  apply() {
    const { fd, places, sector, size } = this.notes, { fd: disk } = this.disk;
    let { position } = this.notes, first = Buffer.from(sector, "base64");
    if (fs.fstatSync(fd).size !== places.reduce((sum, [, length]) => sum + length, position) || places.some(([offset, length]) => !(offset >= 0 && offset + length <= size))) {
      throw new Error("the notes for the reset of a disk are incomplete");
    }
    if (!this.going) this.mark(true);
    for (const [offset, length] of places) {
      const bytes = readAll(fd, Buffer.allocUnsafe(length), position);
      position += length;
      if (offset >= SECTOR) { writeAll(disk, bytes, offset); continue; }
      bytes.copy(first, offset);
      writeAll(disk, bytes.subarray(SECTOR - offset), SECTOR);
    }
    fs.fsyncSync(disk);
    this.#end(first);
  }

  // Leaves the notes where they are, for another try.
  close() {
    const { fd } = this.notes;
    this.notes.fd = undefined;
    if (fd !== undefined) fs.closeSync(fd);
  }

  // Before the disk has changed
  cancel() { this.#end(Buffer.from(this.notes.sector, "base64")); }

  #end(first) {
    writeAll(this.disk.fd, first, 0);
    fs.fsyncSync(this.disk.fd);
    // Without the mark nobody needs the notes. Those of a copied disk can still be needed by the other one.
    this.close();
    if (this.notes.inode === inode(this.disk.fd)) try { fs.rmSync(this.notes.file, { force: true }); } catch {}
  }
}

// What the disks of a cluster wait for. When it is there, all of them go back, also after a crash.
export const newRecord = folder => path.join(folder, BESIDE + randomUUID());
export function commitReset(record) { fs.closeSync(create(record, fd => writeAll(fd, Buffer.from(MAGIC + "\n")))); }
// For a folder whose disks are all open, so that none waits any more
export function forgetRecords(folder) {
  for (const name of fs.readdirSync(folder)) {
    if (!name.startsWith(BESIDE) || !UUID.test(name.slice(BESIDE.length))) continue;
    const file = path.join(folder, name);
    try { if (fs.readFileSync(file, "utf8") === MAGIC + "\n") fs.rmSync(file, { force: true }); } catch {}
  }
}

export const resetIsOpen = ({ fd }) => !!readMark(fd);

// For a disk that is locked. Returns "finished", "cancelled", or nothing if there was nothing to do.
export function finishReset(disk) {
  const reset = DiskReset.find(disk);
  if (!reset) return removeLeft(disk);
  try {
    if (reset.decided) { reset.apply(); return "finished"; }
    reset.cancel();
    return "cancelled";
  } finally { reset.close(); }
}

// Notes of this very file that no mark names: it ended before the disk was touched, or just after.
function removeLeft({ path: disk, fd }) {
  const real = fs.realpathSync(disk), folder = path.dirname(real), start = path.basename(real) + BESIDE;
  let names;
  try { names = fs.readdirSync(folder); } catch { return; }
  for (const name of names) {
    const id = name.startsWith(start) && name.slice(start.length);
    if (!id || !UUID.test(id)) continue;
    try {
      const file = path.join(folder, name), notes = readNotes(file);
      fs.closeSync(notes.fd);
      if (notes.id === id && notes.inode === inode(fd)) fs.rmSync(file, { force: true });
    } catch {}
  }
}
