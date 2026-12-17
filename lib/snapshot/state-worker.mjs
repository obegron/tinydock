import { isMarkedAsUntransferable, parentPort, workerData } from "node:worker_threads";
import { readState } from "./codec.mjs";
import { checkCompatibility, imageDigest } from "./format.mjs";

if (workerData.distDir) {
  checkCompatibility(workerData.manifest, { image: imageDigest(workerData.distDir) });
}
const raw = readState(workerData.dir, workerData.manifest);
// Small states can share a Node buffer pool that cannot be transferred.
const data = isMarkedAsUntransferable(raw.buffer) ? Uint8Array.from(raw) : raw;
parentPort.postMessage(data, [data.buffer]);
