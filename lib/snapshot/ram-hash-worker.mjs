import { createHash } from "node:crypto";
import { ramDigest } from "./ram-digest.mjs";
import { parentPort, workerData } from "node:worker_threads";

if (workerData.leaf) {
  parentPort.on("message", bytes => {
    const digest = createHash("sha256").update(bytes).digest();
    bytes.buffer.transfer(0);
    parentPort.postMessage(digest);
  });
} else {
  // Include every frame in order, including those already matching the heap.
  const hash = ramDigest(workerData.codec);
  let remaining = workerData.count;
  parentPort.on("message", bytes => {
    hash.update(bytes);
    // Release the transferred frame without waiting for the next GC.
    bytes?.buffer.transfer(0);
    parentPort.postMessage(--remaining ? null : "sha256:" + hash.digest("hex"));
  });
}
