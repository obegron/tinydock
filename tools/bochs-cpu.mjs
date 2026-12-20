// Offline comparison. Capture separately for each Bochs build, then alternate
// restore order so that neither build always runs first. Time only guest jobs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { save, restore } from "../lib/index.mjs";
import { localBochs } from "../lib/dist.mjs";

const [candidate, baseline = localBochs()] = process.argv.slice(2);
if (!candidate) throw new Error("Usage: node tools/bochs-cpu.mjs CANDIDATE_DIR [BASELINE_DIR]");
const builds = { baseline, candidate };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-bochs-cpu-"));
process.env.TINYDOCK_EMULATOR = "bochs";

async function sample(name) {
  process.env.TINYDOCK_BOCHS_DIR = path.resolve(builds[name]);
  const vm = await restore(path.join(root, name), { signal: AbortSignal.timeout(60000) });
  try {
    const device = await vm.exec("cat /sys/devices/system/clockevents/clockevent0/current_device");
    assert.equal(device.trim(), "pit", "Expected the real-time PIT");
    // Measure process CPU across the same guest sleep on every restore.
    // The guest command and its completion also exercise interrupt delivery.
    const cpu = process.cpuUsage();
    const before = performance.now();
    await vm.exec("sleep 2");
    const sleepMs = Math.round(performance.now() - before);
    const { user, system } = process.cpuUsage(cpu);
    assert.ok(sleepMs >= 1900, "Guest clock ran too fast");
    await vm.exec("awk 'BEGIN {print 1}'; echo foo | gzip | wc -c");
    const start = performance.now();
    const result = await vm.exec("awk 'BEGIN {for (i=0;i<10000;i++) x=(x+i)%10007; print x}'");
    const middle = performance.now();
    await vm.exec("gzip -c < /tmp/input > /tmp/output.gz");
    const end = performance.now();
    assert.equal(result.trim(), String(9999 * 10000 / 2 % 10007));
    await vm.exec("gzip -dc /tmp/output.gz | cmp - /tmp/input");
    return { sleepMs, sleepCpuMs: Math.round((user + system) / 1000),
      awkMs: Math.round(middle - start), gzipMs: Math.round(end - middle) };
  } finally { await vm.close(); }
}

try {
  for (const [name, dir] of Object.entries(builds)) {
    process.env.TINYDOCK_BOCHS_DIR = path.resolve(dir);
    await save(path.join(root, name), { exec: "dd if=/dev/zero of=/tmp/input bs=512k count=1" });
  }
  for (let round = 1; round <= 4; round++) {
    const order = Object.keys(builds);
    if (round % 2 === 0) order.reverse();
    for (const name of order) console.log(JSON.stringify({ round, name, ...await sample(name) }));
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
