import { on } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { memoryFrames } from "./memory-reader.mjs";

const received = on(parentPort, "message");
for await (const bytes of memoryFrames(workerData)) {
  // Allow one frame in transit while the VM copies the previous one.
  parentPort.postMessage(bytes, bytes ? [bytes.buffer] : []);
  await received.next();
}
parentPort.postMessage(undefined);
parentPort.close();
