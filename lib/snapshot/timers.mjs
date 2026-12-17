// The glue and WASM digests in format.mjs pin this function-table layout.
// The CPU loop schedules itself with 10 ms when idle and zero when busy.
const cpuLoop = 7;
const idleMs = 10;

export function snapshotTimers(invoke, now = () => performance.now()) {
  const pending = new Map();
  let cpuArg, runningCpu = false;

  function schedule(func, arg, delay) {
    const idle = runningCpu && func === cpuLoop && arg === cpuArg && delay === idleMs;
    const timer = setTimeout(() => {
      if (!pending.delete(timer)) return;
      runningCpu = func === cpuLoop && arg === cpuArg;
      try { invoke(func, arg); }
      finally { runningCpu = false; }
    }, delay);
    pending.set(timer, { func, arg, due: now() + delay, idle });
  }

  function resume(saved) {
    if (saved.length === 1 && saved[0][0] === cpuLoop) cpuArg = saved[0][1];
    for (const timer of saved) schedule(...timer);
  }

  // Keep the CPU loop out of the Ethernet handler. Replace only a fresh
  // idle sleep, leaving saved deadlines and queued wakeups untouched.
  function onPacket() {
    if (pending.size !== 1) return;
    const [timer, entry] = pending.entries().next().value;
    if (!entry.idle || entry.due - now() <= 1) return;
    pending.delete(timer);
    clearTimeout(timer);
    schedule(entry.func, entry.arg, 0);
  }

  function capture() {
    const time = now();
    return Array.from(pending.values(), ({ func, arg, due }) => [func, arg, Math.max(0, due - time)]);
  }

  function stop() {
    for (const timer of pending.keys()) clearTimeout(timer);
    pending.clear();
  }

  return { schedule, resume, onPacket, capture, stop };
}
