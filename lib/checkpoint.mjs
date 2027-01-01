// A checkpoint of a running VM, in the memory of its worker: the emulator's
// heap, which holds the guest and its devices, and what was on the disk before
// each later write. Going back copies only what is different now.
import fs from "node:fs";

const page = 64 << 10, chunkPages = 4;
const zeros = Buffer.alloc(page);

export class SavedMemory {
  // others: earlier ones. What is the same there is not kept twice.
  constructor(heap, others = []) {
    this.pages = new Array(Math.ceil(heap.length / page)); // undefined: zeros
    this.bytes = 0; // beside what the others hold
    const bytes = Buffer.from(heap.buffer, heap.byteOffset, heap.length);
    let chunk, used = chunkPages;
    for (let i = 0; i < this.pages.length; i++) {
      const now = bytes.subarray(i * page, (i + 1) * page);
      if (now.equals(zeros.subarray(0, now.length))) continue;
      const same = others.find(({ pages }) => pages[i]?.length === now.length && now.equals(pages[i]));
      if (same) { this.pages[i] = same.pages[i]; continue; }
      if (used === chunkPages) { chunk = Buffer.allocUnsafeSlow(chunkPages * page); used = 0; }
      this.pages[i] = chunk.subarray(used * page, used * page + now.length);
      used++;
      now.copy(this.pages[i]);
      this.bytes += page;
    }
  }

  // The heap can have grown since. Returns how many bytes were different.
  restore(heap) {
    const bytes = Buffer.from(heap.buffer, heap.byteOffset, heap.length);
    let changed = 0;
    for (let i = 0; i * page < heap.length; i++) {
      const now = bytes.subarray(i * page, (i + 1) * page), saved = this.pages[i] ?? zeros;
      if (saved.length >= now.length ? now.equals(saved.subarray(0, now.length)) : now.subarray(0, saved.length).equals(saved) && now.subarray(saved.length).equals(zeros.subarray(saved.length))) continue;
      saved.copy(now);
      if (saved.length < now.length) now.fill(0, saved.length);
      changed += now.length;
    }
    return changed;
  }
}

// What the disk held before the writes since the checkpoint, in a file without
// a name. read(bytes, offset) and write(bytes, offset) are for the disk. With
// several checkpoints each has its own, and going back to one is a write for the others.
export class DiskUndo {
  constructor({ size, read, write, open }) {
    Object.assign(this, { size, read, write, fd: open() });
    this.blocks = new Map(); // block of the disk -> place in the file
    this.block = Buffer.allocUnsafeSlow(page);
  }

  before(offset, length) {
    for (let n = Math.floor(offset / page); n * page < offset + length; n++) {
      if (this.blocks.has(n)) continue;
      const place = this.blocks.size, bytes = this.block.subarray(0, Math.min(page, this.size - n * page));
      this.read(bytes, n * page);
      for (let done = 0; done < bytes.length;) done += fs.writeSync(this.fd, bytes, done, bytes.length - done, place * page + done);
      this.blocks.set(n, place);
    }
  }

  // Where the changed blocks are on the disk, and what was in them, one after another
  places() { return Array.from(this.blocks.keys(), n => [n * page, Math.min(page, this.size - n * page)]); }
  *old() {
    for (const [n, place] of this.blocks) {
      const bytes = this.block.subarray(0, Math.min(page, this.size - n * page));
      for (let done = 0; done < bytes.length;) {
        const got = fs.readSync(this.fd, bytes, done, bytes.length - done, place * page + done);
        if (!got) throw new Error("the undo log of the disk is incomplete");
        done += got;
      }
      yield bytes;
    }
  }

  restore() {
    const offsets = this.blocks.keys();
    for (const bytes of this.old()) this.write(bytes, offsets.next().value * page);
    return this.clear();
  }

  // The same checkpoint can be used again: what went back is no change.
  clear() {
    const bytes = this.blocks.size * page;
    this.blocks.clear();
    fs.ftruncateSync(this.fd, 0);
    return bytes;
  }

  close() { fs.closeSync(this.fd); }
}
