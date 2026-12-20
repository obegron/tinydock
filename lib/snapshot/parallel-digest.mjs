import { createHash } from "node:crypto";
import { on } from "node:events";
import { Worker } from "node:worker_threads";
import { block, check } from "./format.mjs";

// Native V2 frames are already split at the digest's leaf boundaries.
// Workers receive ownership after the heap copy. Consume their replies in
// input order, even when a short final frame finishes before a full one.
export function parallelDigest() {
  const root = createHash("sha256");
  const lanes = [], pending = [];
  let next = 0, zero;
  // Start alongside the reader, before the first frame arrives.
  try {
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL("./ram-hash-worker.mjs", import.meta.url), {
        workerData: { leaf: true }, execArgv: [],
      });
      lanes.push({ worker, replies: on(worker, "message", { close: ["exit"] }) });
    }
  } catch (error) {
    for (const { worker } of lanes) worker.terminate();
    throw error;
  }
  async function receive() {
    const replies = pending.shift();
    if (!replies) return root.update(zero);
    const { done, value } = await replies.next();
    check(!done, "RAM hash worker exited early");
    root.update(value[0]);
  }
  return {
    phase: "ramHashWait",
    async update(bytes) {
      if (pending.length === 3 * lanes.length) await receive();
      if (bytes === null) {
        zero ??= createHash("sha256").update(Buffer.alloc(block)).digest();
        pending.push(null);
        return;
      }
      const lane = lanes[next++ % lanes.length];
      lane.worker.postMessage(bytes, [bytes.buffer]);
      pending.push(lane.replies);
    },
    async digest() {
      while (pending.length) await receive();
      return "sha256:" + root.digest("hex");
    },
    close() { return Promise.all(lanes.map(({ worker }) => worker.terminate())); },
  };
}
