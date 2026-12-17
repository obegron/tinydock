import fs from "node:fs";

for (const file of process.argv.slice(2)) {
  const log = fs.readFileSync(file, "utf8");
  const starts = [...log.matchAll(/container-start done (\d+)ms/g)].map(m => Number(m[1]));
  const stops = [...log.matchAll(/remove done (\d+)ms/g)].map(m => Number(m[1]));
  const vms = [...log.matchAll(/vm-\d+ container-started mark/g)].length;
  const phases = new Map();
  for (const [, json] of log.matchAll(/^\[timing\] (.+)$/gm)) {
    const event = JSON.parse(json);
    if (event.status !== "done") continue;
    if (!phases.has(event.phase)) phases.set(event.phase, []);
    phases.get(event.phase).push(event.durationMs);
  }
  function median(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2;
  }
  console.log({ file, tests: log.match(/^\s*Tests +(.+)$/m)?.[1], time: log.match(/Duration +([\d.]+s)/)?.[1],
    starts: starts.length, stops: stops.length, vms, medianStartMs: median(starts), medianStopMs: median(stops),
    ...(phases.size ? { medianPhaseMs: Object.fromEntries([...phases].map(([name, ms]) => [name, median(ms)])) } : {}) });
}
