import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";

// One ordered SHA-256 stream, including frames that matched the heap.
const hash = createHash("sha256");
let remaining = workerData;
parentPort.on("message", bytes => {
  hash.update(bytes);
  // Release the transferred frame without waiting for the next GC.
  bytes.buffer.transfer(0);
  parentPort.postMessage(--remaining ? null : "sha256:" + hash.digest("hex"));
});
