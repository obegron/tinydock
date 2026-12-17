import fs from "node:fs";

for (const file of process.argv.slice(2)) {
  const log = fs.readFileSync(file, "utf8");
  const starts = [...log.matchAll(/container-start done (\d+)ms/g)].map(m => Number(m[1]));
  const stops = [...log.matchAll(/remove done (\d+)ms/g)].map(m => Number(m[1]));
  const vms = [...log.matchAll(/vm-\d+ container-started mark/g)].length;
  const phases = new Map();
  const parts = new Map();
  function collect(map, name, ms) {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(ms);
  }
  for (const [, json] of log.matchAll(/^\[timing\] (.+)$/gm)) {
    const event = JSON.parse(json);
    if (event.status !== "done") continue;
    collect(phases, event.phase, event.durationMs);
    for (const [name, ms] of Object.entries(event.decode?.partsMs ?? {})) collect(parts, name, ms);
  }
  function median(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2;
  }
  const medians = map => Object.fromEntries([...map].map(([name, ms]) => [name, median(ms)]));
  console.log({ file, tests: log.match(/^\s*Tests +(.+)$/m)?.[1], time: log.match(/Duration +([\d.]+s)/)?.[1],
    starts: starts.length, stops: stops.length, vms, medianStartMs: median(starts), medianStopMs: median(stops),
    ...(phases.size ? { medianPhaseMs: medians(phases) } : {}),
    ...(parts.size ? { medianDecodePartsMs: medians(parts) } : {}) });
}
