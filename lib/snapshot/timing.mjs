import { check } from "./format.mjs";

// A single startup has sequential phases. Keep diagnostics separate from
// command output and never include scripts, paths or exception messages.
export function timings(operation, sink) {
  check(sink === undefined || typeof sink === "function", "onTiming must be a function");
  const started = performance.now();
  let phase, since, marker, timer;
  function emit(status, now) {
    if (!sink) return;
    const event = { operation, phase, status, elapsedMs: Math.round(now - started),
      durationMs: Math.round(now - since) };
    if (marker) event.marker = marker;
    try { Promise.resolve(sink(event)).catch(() => {}); } catch {}
  }
  function finish(status = "done", now = performance.now()) {
    if (!phase) return;
    clearInterval(timer);
    emit(status, now);
    phase = marker = undefined;
  }
  function begin(next) {
    const now = performance.now();
    finish("done", now);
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
      error = Object.assign(new Error(`Snapshot ${operation} timed out during ${phase} after ${ms} ms${detail}`,
        { cause: error }), { name: "TimeoutError", phase, durationMs: ms });
    }
    finish("error", now);
    return error;
  }
  return { begin, finish, progress, failure };
}
