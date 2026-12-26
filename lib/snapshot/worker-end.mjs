import { parentPort, Worker } from "node:worker_threads";

// Node.js before 26 aborts the whole process when terminate() stops a thread
// that is just making a zstd stream. So threads that use zstd end themselves
// when asked, between two pieces of work, and their own threads before that.
const END = "tinydock-end", threads = new Set();
const patience = 3000;

export function zstdWorker(file, options) {
  const worker = new Worker(file, options);
  threads.add(worker);
  worker.once("exit", () => threads.delete(worker));
  return worker;
}

// The time limit is for a thread that hangs.
export async function endWorker(worker) {
  if (worker.threadId < 0) return;
  const exited = new Promise(resolve => worker.once("exit", resolve));
  worker.postMessage(END);
  const timer = setTimeout(() => worker.terminate(), patience);
  try { await exited; } finally { clearTimeout(timer); }
}

// Called in the thread. It does not keep the thread alive.
export function endWhenAsked() {
  parentPort.on("message", async message => {
    if (message !== END) return;
    await Promise.all([...threads].map(endWorker));
    process.exit();
  });
  parentPort.unref();
}
