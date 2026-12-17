import { parentPort, workerData } from "node:worker_threads";
import { readState } from "./codec.mjs";

const raw = readState(workerData.dir, workerData.manifest);
parentPort.postMessage(raw, [raw.buffer]);
