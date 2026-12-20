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
  // The VM copies 1 MiB while two libuv reads prefault 1.5 MiB each.
  // All three ranges start on page boundaries and never overlap.
  const first = block / 4;
  const stride = (block - first) / 2;
  const ready = [];
  try {
    for (let i = first; i < block; i += stride) {
      ready.push(new Promise(resolve => {
        fs.read(fd, heap, offset + i, stride, null, resolve);
      }));
    }
    heap.set(bytes.subarray(0, first), offset);
  } finally {
    // All reads must stop before any overwrite, including on short reads
    // or errors. The frame itself always supplies every final byte.
    await Promise.allSettled(ready);
  }
  heap.set(bytes.subarray(first), offset + first);
}
