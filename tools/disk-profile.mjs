// node tools/disk-profile.mjs [dist] [--virtio] [--random=PATH]
// gcc -O2 -static -s tools/disk-random.c -o out/disk-random
// Measure guest ext4 throughput and synchronous host file time on a disposable disk.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { prepareDisk } from "../lib/disk.mjs";
import { diskStats } from "./disk-stats.mjs";
import { VM } from "../lib/vm.mjs";

if (isMainThread) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-disk-profile-"));
  let disk, vm;
  const timeout = setTimeout(() => vm?.terminate(), 180000);
  try {
    disk = prepareDisk(path.join(dir, "test.img"), "1G");
    disk.virtio = process.argv.includes("--virtio");
    vm = new VM({
      distDir: path.resolve(process.argv.slice(2).find(a => !a.startsWith("--")) || "dist"), mem: 1536, disk,
      cmdline: `TD_AGENT=1 NODOCKER=1 TD_DISK_SIZE=${disk.size} TD_DISK_NEW=1`,
    });
    if (process.env.VERBOSE) {
      vm.on("console", data => process.stderr.write(data));
      vm.on("log", msg => console.error(msg));
    }
    const info = await vm.start(new URL(import.meta.url)).ready;
    assert.equal(info.data, "disk");
    async function run(script) {
      const result = await vm.run(script);
      assert.equal(result.rc, 0, result.output);
      return result.output.trim();
    }
    await run(`grep -q '^/dev/${disk.virtio ? "vda" : "nbd0"} /mnt/data ' /proc/mounts`);
    const random = process.argv.find(arg => arg.startsWith("--random="))?.slice(9);
    if (random) {
      const id = vm.shareFile(path.resolve(random));
      try {
        await run(`tdio cat file/${id} >/tmp/random && chmod +x /tmp/random`);
      } finally { vm.unshareFile(id); }
      const count = Number(await run("/tmp/random init 0"));
      assert.ok(count > 0);
      for (let trial = 1; trial <= 3; trial++) {
        for (const op of ["write", "read"]) {
          await diskStats(vm);
          const start = performance.now();
          const done = await run(`/tmp/random ${op} ${trial}`);
          const ms = performance.now() - start;
          assert.equal(Number(done), count);
          const host = await diskStats(vm);
          assert.ok(host[op + "Sync"]?.bytes >= count * 4096);
          if (op === "write") assert.ok(host.fdatasyncSync?.calls >= count, "missing host flushes");
          console.log(JSON.stringify({ trial, virtio: disk.virtio, op, count, ms, iops: count * 1000 / ms, host }));
        }
      }
    } else for (let trial = 1; trial <= 3; trial++) {
      for (const dir of ["/tmp", "/mnt/data"]) {
        for (const [op, args] of [
          ["write", `if=/dev/zero of=${dir}/t conv=fsync`],
          ["read", `if=${dir}/t of=/dev/null`],
        ]) {
          await run("sync && echo 3 >/proc/sys/vm/drop_caches");
          await diskStats(vm);
          const start = performance.now();
          await run(`dd ${args} bs=1M count=64`);
          const ms = performance.now() - start;
          const host = await diskStats(vm);
          if (dir === "/mnt/data") {
            assert.ok(host[op + "Sync"]?.bytes >= 64 * 1024 ** 2);
            if (op === "write") assert.ok(host.fdatasyncSync?.calls > 0, "guest fsync did not reach the host");
          }
          console.log(JSON.stringify({ trial, virtio: disk.virtio, dir, op, ms, MiBs: 64000 / ms, host }));
        }
        await run(`rm ${dir}/t`);
      }
    }
    await run("td-shutdown");
  } finally {
    clearTimeout(timeout);
    await vm?.terminate();
    if (disk) fs.closeSync(disk.fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} else {
  // Instrument only the emulator worker and only the image descriptor.
  let stats = {};
  for (const name of ["readSync", "writeSync", "fdatasyncSync"]) {
    const original = fs[name];
    fs[name] = function (fd, ...args) {
      if (fd !== workerData.disk.fd) return original(fd, ...args);
      const entry = stats[name] ??= { calls: 0, bytes: 0, ms: 0 };
      const start = performance.now();
      const bytes = original(fd, ...args);
      entry.ms += performance.now() - start;
      entry.calls++;
      entry.bytes += bytes ?? 0;
      return bytes;
    };
  }
  parentPort.on("message", ({ type }) => {
    if (type !== "disk-stats") return;
    parentPort.postMessage({ type, stats });
    stats = {};
  });
  await import("../lib/emulator-worker.mjs");
}
