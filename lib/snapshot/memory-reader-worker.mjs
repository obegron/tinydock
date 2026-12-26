import { on } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { memoryFrames } from "./memory-reader.mjs";
import { endWhenAsked } from "./worker-end.mjs";

endWhenAsked();
const received = on(parentPort, "message");
parentPort.ref();
let sent = 0;
for await (const bytes of memoryFrames(workerData)) {
  // Allow up to three frames in transit while the VM copies the previous one.
  parentPort.postMessage(bytes, bytes ? [bytes.buffer] : []);
  if (++sent >= 3) await received.next();
}
parentPort.postMessage(undefined);
parentPort.close();
