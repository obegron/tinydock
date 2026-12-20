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

export async function copyFreshBlock(fd, heap, offset, bytes) {
  // Split on page boundaries so the three writers fault distinct pages.
  const stride = Math.ceil(block / 3 / 4096) * 4096;
  const ready = [];
  try {
    for (let i = stride; i < block; i += stride) {
      ready.push(new Promise(resolve => {
        fs.read(fd, heap, offset + i, Math.min(stride, block - i), null, resolve);
      }));
    }
    heap.set(bytes.subarray(0, stride), offset);
  } finally {
    // All reads must stop before any overwrite, including on short reads
    // or errors. The frame itself always supplies every final byte.
    await Promise.allSettled(ready);
  }
  heap.set(bytes.subarray(stride), offset + stride);
}
