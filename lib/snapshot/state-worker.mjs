import { isMarkedAsUntransferable, parentPort, workerData } from "node:worker_threads";
import { readState } from "./codec.mjs";
import { endWhenAsked } from "./worker-end.mjs";

endWhenAsked();

const raw = await readState(workerData.dir, workerData.manifest, undefined, workerData.distDir);
// Small states can share a Node buffer pool that cannot be transferred.
const data = isMarkedAsUntransferable(raw.buffer) ? Uint8Array.from(raw) : raw;
parentPort.postMessage(data, [data.buffer]);
