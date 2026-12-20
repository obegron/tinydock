import fs from "node:fs";
import { block } from "./format.mjs";

// A first write to newly grown WASM memory has to allocate physical pages.
// On Linux let libuv fault in two ranges while the VM writes the first.
// This is optional even on Linux (e.g. restricted access to /dev/zero).
export function openZero() {
  if (process.platform !== "linux") return;
  try {
    return fs.openSync("/dev/zero", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch { return undefined; }
}

// One WASM page. Coalesce adjacent nonzero pages to keep dense frames
// down to one write per range. Check all bytes, including the last one.
const page = 64 << 10;
const zeros = Buffer.alloc(page);
function nonzeroRanges(bytes, start, end) {
  const ranges = [];
  let from = start;
  for (let i = start; i < end; i += page) {
    if (!bytes.subarray(i, i + page).equals(zeros)) continue;
    if (i > from) ranges.push([from, i]);
    from = i + page;
  }
  if (end > from) ranges.push([from, end]);
  return ranges;
}

// Only for full frames in memory guaranteed zero by the allocator.
// Prefaulting zero pages would defeat the savings from skipping the copy.
export async function copyFreshBlock(fd, heap, offset, bytes) {
  const first = block / 4;
  const stride = (block - first) / 2;
  const ready = [], later = [];
  let copied = 0;
  function write(ranges) {
    for (const [start, end] of ranges) {
      heap.set(bytes.subarray(start, end), offset + start);
      copied += end - start;
    }
  }
  try {
    for (let i = first; i < block; i += stride) {
      const ranges = nonzeroRanges(bytes, i, i + stride);
      if (!ranges.length) continue;
      later.push(...ranges);
      const views = ranges.map(([a, b]) => heap.subarray(offset + a, offset + b));
      ready.push(new Promise(resolve => fs.readv(fd, views, null, resolve)));
    }
    write(nonzeroRanges(bytes, 0, first));
  } finally {
    // All reads must stop before any overwrite, including on short reads
    // or errors. The frame itself always supplies every final byte.
    await Promise.allSettled(ready);
  }
  write(later);
  return copied;
}
