// A checkpoint of a running VM, in the memory of its worker: the emulator's
// heap, which holds the guest and its devices, and what was on the disk before
// each later write. Going back copies only what is different now.
import fs from "node:fs";

const page = 64 << 10, chunkPages = 1024;
const zeros = Buffer.alloc(page);

export class SavedMemory {
  constructor(heap) {
    this.length = heap.length;
    this.places = new Int32Array(Math.ceil(heap.length / page)).fill(-1); // -1: zeros
    this.chunks = [];
    this.count = 0;
    const bytes = Buffer.from(heap.buffer, heap.byteOffset, heap.length);
    for (let i = 0; i < this.places.length; i++) {
      const now = bytes.subarray(i * page, (i + 1) * page);
      if (now.equals(zeros.subarray(0, now.length))) continue;
      if (this.count % chunkPages === 0) this.chunks.push(Buffer.allocUnsafeSlow(chunkPages * page));
      this.places[i] = this.count++;
      now.copy(this.#at(this.places[i]));
    }
  }

  #at(place) {
    const start = place % chunkPages * page;
    return this.chunks[Math.floor(place / chunkPages)].subarray(start, start + page);
  }

  get bytes() { return this.count * page; }

  // The heap can have grown since. Returns how many bytes were different.
  restore(heap) {
    const bytes = Buffer.from(heap.buffer, heap.byteOffset, heap.length);
    let changed = 0;
    for (let i = 0; i * page < heap.length; i++) {
      const now = bytes.subarray(i * page, (i + 1) * page), place = this.places[i] ?? -1;
      const saved = (place < 0 ? zeros : this.#at(place)).subarray(0, now.length);
      if (now.equals(saved)) continue;
      saved.copy(now);
      changed += now.length;
    }
    return changed;
  }
}

// What the disk held before the writes since the checkpoint, in a file without
// a name. read(bytes, offset) and write(bytes, offset) are for the disk.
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

  // The same checkpoint can be used again: what went back is no change.
  restore() {
    for (const [n, place] of this.blocks) {
      const bytes = this.block.subarray(0, Math.min(page, this.size - n * page));
      for (let done = 0; done < bytes.length;) {
        const got = fs.readSync(this.fd, bytes, done, bytes.length - done, place * page + done);
        if (!got) throw new Error("the undo log of the disk is incomplete");
        done += got;
      }
      this.write(bytes, n * page);
    }
    const bytes = this.blocks.size * page;
    this.blocks.clear();
    fs.ftruncateSync(this.fd, 0);
    return bytes;
  }

  close() { fs.closeSync(this.fd); }
}
