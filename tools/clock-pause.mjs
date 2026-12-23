// Does the guest's clock ever go back when the emulator has to catch up?
// Freezes this process for a few seconds while a restored VM runs, as a
// suspended or overloaded host does, and resyncs the clock all the time.
//   node tools/clock-pause.mjs SNAPSHOT [idle|busy] [FREEZE_SECONDS]
// TINYDOCK_LIB: the lib folder of another checkout, to compare. Not for Windows.
import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [snapshot, load = "idle", freeze = "8"] = process.argv.slice(2);
const lib = process.env.TINYDOCK_LIB ?? path.join(import.meta.dirname, "..", "lib");
const { restore } = await import(pathToFileURL(path.join(lib, "index.mjs")));
const vm = await restore(path.resolve(snapshot), { autoForward: false });
let failed = true;
try {
  if (load === "busy") await vm.exec("(while :; do gzip -c /bin/busybox >/dev/null; done) >/dev/null 2>&1 &");
  // /proc/timer_list has the time and the offset of the wall clock in ns
  const read = `awk '/^now at/{n=$3} /^ clock 1:/{c=1} c&&/offset:/{printf "%s %s\\n", n, $2; exit}' /proc/timer_list`;
  await vm.exec(`(e=$(( $(cut -d. -f1 /proc/uptime) + ${Number(freeze) + 14} )); while [ $(cut -d. -f1 /proc/uptime) -lt $e ]; do ${read}; tdio clock 20; done >/tmp/clock.log; touch /tmp/clock.done) >/dev/null 2>&1 &`);
  spawn("sh", ["-c", `sleep 2; kill -STOP ${process.pid}; sleep ${Number(freeze)}; kill -CONT ${process.pid}`], { stdio: "ignore", detached: true });
  while (!/yes/.test(await vm.exec("[ -e /tmp/clock.done ] && echo yes || sleep 1")));
  const rows = (await vm.exec("cat /tmp/clock.log")).trim().split("\n").map(l => l.split(" ").map(Number));
  let forward = 0, setBack = 0; // sums: resyncs in a row divide a step
  for (let n = 1; n < rows.length; n++) {
    const step = (rows[n][1] - rows[n - 1][1]) / 1e9; // how the clock was set
    if (step < 0) setBack += step; else forward += step;
  }
  let off = 0, waited = 0; // the catch-up can last longer than the readings
  for (const begin = Date.now(); ; waited = (Date.now() - begin) / 1000) {
    const before = Date.now(), wall = Number((await vm.exec(`${read} | awk '{printf "%.0f", ($1+$2)/1e6}'`)).trim()), after = Date.now();
    off = wall < before ? wall - before : wall > after ? wall - after : 0;
    if (Math.abs(off) <= 50 || waited > 20) break;
  }
  failed = setBack < -1 || Math.abs(off) > 50;
  console.log(`${failed ? "FAILED" : "ok"} ${load}, frozen ${freeze} s: ${rows.length} readings; clock set forward by ${forward.toFixed(2)} s and back by ${(-setBack).toFixed(2)} s; ${off} ms off the host after ${waited.toFixed(1)} s more`);
} finally { await vm.close(); }
process.exit(failed ? 1 : 0);
