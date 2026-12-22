import { check } from "./format.mjs";

// A single startup has sequential phases. Keep diagnostics separate from
// command output and never include scripts, paths or exception messages.
export function timings(operation, sink) {
  check(sink === undefined || typeof sink === "function", "onTiming must be a function");
  const started = performance.now();
  let phase, since, marker, timer;
  function emit(status, now, decode) {
    if (!sink) return;
    const event = { operation, phase, status, elapsedMs: Math.round(now - started),
      durationMs: Math.round(now - since) };
    if (decode) event.decode = decode;
    if (marker) event.marker = marker;
    try { Promise.resolve(sink(event)).catch(() => {}); } catch {}
  }
  function finish(status = "done", now = performance.now(), decode) {
    if (!phase) return;
    clearInterval(timer);
    emit(status, now, decode);
    phase = marker = undefined;
  }
  function begin(next, decode) {
    const now = performance.now();
    finish("done", now, decode);
    phase = next;
    since = now;
    emit("start", now);
    if (sink) timer = setInterval(() => emit("progress", performance.now()), 10000).unref();
  }
  function progress(label) {
    if (phase !== "setup" || !/^[a-zA-Z0-9._-]{1,64}$/.test(label)) return;
    marker = label;
    emit("progress", performance.now());
  }
  function failure(error) {
    const now = performance.now();
    if (phase && error?.name === "TimeoutError") {
      const ms = Math.round(now - since);
      const detail = marker ? " (last marker " + marker + ")" : "";
      const { output } = error;
      const last = output?.trim().split("\n").slice(-10).join("\n");
      error = Object.assign(new Error(`Snapshot ${operation} timed out during ${phase} after ${ms} ms${detail}` +
        (last ? `\nLast setup output:\n${last}` : ""),
        { cause: error }), { name: "TimeoutError", phase, durationMs: ms, ...(output !== undefined && { output }) });
    }
    finish("error", now);
    return error;
  }
  return { enabled: !!sink, begin, finish, progress, failure };
}

// Accumulate disjoint wall-clock intervals in the VM worker locally
// so even thousands of chunks cost just one message to the parent.
export function decodeTimings(now = () => performance.now()) {
  const partsMs = {};
  const started = now();
  let since = started, current = "other", copiedBytes = 0, skippedBytes = 0;
  function start(next) {
    const time = now();
    partsMs[current] = (partsMs[current] ?? 0) + (time - since);
    since = time;
    current = next;
  }
  return {
    start,
    ram(length, copied) {
      if (copied) copiedBytes += length;
      else skippedBytes += length;
    },
    finish() {
      start("other");
      for (const name of Object.keys(partsMs)) partsMs[name] = Math.round(partsMs[name] * 100) / 100;
      return { durationMs: Math.round(since - started), partsMs, copiedBytes, skippedBytes };
    },
  };
}
