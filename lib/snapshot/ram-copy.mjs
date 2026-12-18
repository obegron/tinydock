import fs from "node:fs";
import { block } from "./format.mjs";

// A first write to newly grown WASM memory has to allocate physical pages.
// On Linux let libuv fault in the second half while the VM writes the first.
// This is optional even on Linux (e.g. restricted access to /dev/zero).
export function openZero() {
  if (process.platform !== "linux") return;
  try {
    return fs.openSync("/dev/zero", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch { return undefined; }
}

export async function copyFreshBlock(fd, heap, offset, bytes) {
  const half = block / 2;
  const ready = new Promise(resolve => {
    fs.read(fd, heap, offset + half, half, null, resolve);
  });
  try {
    heap.set(bytes.subarray(0, half), offset);
  } finally {
    // Even a failed or short read is safe. Wait for it to stop writing,
    // then overwrite the entire region with the actual snapshot bytes.
    await ready;
  }
  heap.set(bytes.subarray(half), offset + half);
}
