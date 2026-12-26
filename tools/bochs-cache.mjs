// Exercise Linux file reclaim in a disposable 256 MiB guest. No host mounts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { save, restore } from "../lib/index.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-cache-"));
const dir = path.join(root, "ready");
const signal = AbortSignal.timeout(120000);
const counters = `awk '
  /^MemAvailable:/ { available=$2 }
  /^Cached:/ { cached=$2 }
  /^Shmem:/ { shared=$2 }
  /^pgsteal_file / { reclaimed=$2 }
  /^oom_kill / { killed=$2 }
  END { print available, cached-shared, reclaimed, killed }
' /proc/meminfo /proc/vmstat`;

async function sample(vm, stage, run = true) {
  const values = (await vm.exec(counters)).trim().split(/\s+/).map(Number);
  assert.ok(values.length === 4 && values.every(Number.isFinite), "Missing guest counters");
  const [availableKiB, fileCacheKiB, reclaimedPages, oomKills] = values;
  const row = { stage, availableKiB, fileCacheKiB, reclaimedPages, oomKills };
  if (run) {
    const start = performance.now();
    const output = await vm.exec("busybox time -v docker --version 2>&1");
    row.commandMs = Math.round(performance.now() - start);
    assert.match(output, /Docker version /);
    row.majorFaults = Number(output.match(/Major .*page faults:\s*(\d+)/)?.[1]);
    assert.ok(Number.isInteger(row.majorFaults), "Missing major faults");
  }
  console.log(JSON.stringify(row));
  return row;
}

try {
  await save(dir, { docker: false, signal, exec: "docker --version" });
  const vm = await restore(dir, { signal });
  try {
    const warm = await sample(vm, "warm");
    assert.ok(warm.availableKiB > 210 * 1024, "Expected a fresh Alpine guest");
    await vm.exec(`set -e
      mkdir /tmp/stress
      mount -t tmpfs -o size=220m tmpfs /tmp/stress
      dd if=/dev/zero of=/tmp/stress/base bs=1M count=200 2>/dev/null`);
    const loaded = await sample(vm, "loaded");
    // Reserve room for the agent. Release the extra allocation before
    // starting another Go process so it can fault executable pages back in.
    const extra = Math.min(16, Math.floor(loaded.availableKiB / 1024) - 7);
    assert.ok(extra > 0, "Insufficient guest memory for the pressure stage");
    await vm.exec("dd if=/dev/zero of=/tmp/stress/more bs=1M count=" + extra + " 2>/dev/null");
    const pressure = await sample(vm, "pressure", false);
    await vm.exec("rm /tmp/stress/base /tmp/stress/more");
    await sample(vm, "released");
    const final = await sample(vm, "repeat");
    assert.equal(final.oomKills, warm.oomKills, "Guest OOM killer ran");
    assert.ok(pressure.reclaimedPages > warm.reclaimedPages, "No file reclaim observed");
  } finally { await vm.close(); }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
