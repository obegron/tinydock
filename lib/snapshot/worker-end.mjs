import { MessageChannel, Worker, workerData } from "node:worker_threads";

// Node.js before 26 aborts the whole process when terminate() stops a thread
// that is just making a zstd stream. So threads that use zstd end themselves
// when asked, between two pieces of work, and their own threads before that.
// The request has its own channel: a listener on parentPort would take
// messages before the thread is ready for them.
const threads = new Map();
const patience = 3000;

export function zstdWorker(file, { workerData, transferList = [], ...options }) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(file, { ...options, workerData: { ...workerData, endPort: port2 }, transferList: [...transferList, port2] });
  threads.set(worker, port1);
  worker.once("exit", () => { threads.delete(worker); port1.close(); });
  return worker;
}

// The time limit is for a thread that hangs.
export async function endWorker(worker) {
  const port = threads.get(worker);
  if (!port) return; // it has ended
  const exited = new Promise(resolve => worker.once("exit", resolve));
  port.postMessage(null);
  const timer = setTimeout(() => worker.terminate(), patience);
  try { await exited; } finally { clearTimeout(timer); }
}

// Called in the thread. It does not keep the thread alive.
export function endWhenAsked() {
  const { endPort } = workerData;
  endPort.on("message", async () => {
    await Promise.all([...threads.keys()].map(endWorker));
    process.exit();
  });
  endPort.unref();
}
