import fs from "node:fs";

const args = process.argv.slice(2);
const withSlowTests = args[0] === "--slow-ms";
const files = withSlowTests ? args.slice(2) : args;
const threshold = withSlowTests ? Number(args[1]) : undefined;
if (!files.length || (withSlowTests && (!Number.isSafeInteger(threshold) || threshold < 1))) {
  throw new Error("Usage: node summary.mjs [--slow-ms POSITIVE_INTEGER] LOG ...");
}

for (const file of files) {
  const log = fs.readFileSync(file, "utf8");
  const starts = [...log.matchAll(/container-start done (\d+)ms/g)].map(m => Number(m[1]));
  const stops = [...log.matchAll(/remove done (\d+)ms/g)].map(m => Number(m[1]));
  const vms = [...log.matchAll(/vm-\d+ container-started mark/g)].length;
  const phases = new Map();
  const parts = new Map();
  const ready = [];
  function collect(map, name, ms) {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(ms);
  }
  for (const [, json] of log.matchAll(/^\[timing\] (.+)$/gm)) {
    const event = JSON.parse(json);
    if (event.status !== "done") continue;
    if (event.phase === "application-ready" && Number.isFinite(event.atMs)) ready.push(event);
    collect(phases, event.phase, event.durationMs);
    for (const [name, ms] of Object.entries(event.decode?.partsMs ?? {})) collect(parts, name, ms);
  }
  function median(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2;
  }
  const medians = map => Object.fromEntries([...map].map(([name, ms]) => [name, median(ms)]));
  const restores = ready.map(e => [e.atMs - e.elapsedMs, e.atMs]);
  const { peak: peakRestores, wallMs: restoreWallMs } = overlap(restores);
  const tests = [...log.matchAll(/^\[pg-test\] (.+)$/gm)].map(([, json]) => {
    const { name, startTime, duration } = JSON.parse(json);
    // Vitest starts use whole milliseconds. Ignore fractional tails at a handoff.
    return [startTime, startTime + Math.floor(duration), name];
  });
  const slowTests = [];
  if (withSlowTests) {
    for (const test of tests) {
      const [start, end, name] = test;
      if (end - start < threshold) continue;
      // Concurrent tests may use different fixtures. Report wall time
      // shared with other work, without attributing it to a particular VM.
      const during = ([a, b]) => [Math.max(a, start), Math.min(b, end)];
      const peers = overlap(tests.filter(other => other !== test).map(during));
      slowTests.push({ name, durationMs: end - start, otherTestsMs: peers.wallMs,
        peakOtherTests: peers.peak,
        ...(restores.length ? { restoreOverlapMs: overlap(restores.map(during)).wallMs } : {}) });
    }
  }
  console.log({ file, tests: log.match(/^\s*Tests +(.+)$/m)?.[1], time: log.match(/Duration +([\d.]+s)/)?.[1],
    starts: starts.length, stops: stops.length, vms, medianStartMs: median(starts), medianStopMs: median(stops),
    ...(tests.length ? { timedTests: tests.length, peakTests: overlap(tests).peak } : {}),
    ...(ready.length ? { ready: ready.length, peakRestores, restoreWallMs, medianReadyMs: median(ready.map(e => e.elapsedMs)) } : {}),
    ...(phases.size ? { medianPhaseMs: medians(phases) } : {}),
    ...(parts.size ? { medianDecodePartsMs: medians(parts) } : {}),
    ...(withSlowTests ? { slowTests } : {}) });
}

// Count each millisecond once. End events precede starts at the same time.
function overlap(intervals) {
  const edges = intervals.flatMap(([start, end]) => end > start ? [[start, 1], [end, -1]] : []);
  let active = 0, peak = 0, wallMs = 0, previous = 0;
  for (const [at, delta] of edges.sort(([a, x], [b, y]) => a - b || x - y)) {
    if (active) wallMs += at - previous;
    previous = at;
    active += delta;
    peak = Math.max(peak, active);
  }
  return { peak, wallMs };
}
