// Feed both drivers the same local docker save archive and stopped PG14 seed.
// node tools/disk-postgres.mjs DIST IMAGE.tar SEED.tar [nbd|virtio]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareDisk } from "../lib/disk.mjs";
import { diskStats } from "./disk-stats.mjs";
import { VM } from "../lib/vm.mjs";
import { Relay } from "../lib/relay.mjs";

const [dist, image, seed, driver] = process.argv.slice(2);
if (!seed || (driver && !["nbd", "virtio"].includes(driver))) throw new Error("Expected DIST IMAGE.tar SEED.tar [nbd|virtio]");
for (const file of [image, seed]) assert.ok(fs.statSync(file).isFile());
for (const mode of driver ? [driver] : ["nbd", "virtio"]) await bench(mode);

async function bench(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-disk-pg-"));
  const signal = AbortSignal.timeout(900000);
  const relay = new Relay();
  const log = (phase, data) => console.log(JSON.stringify({ mode, phase, ...data }));
  let disk, vm;
  try {
    disk = prepareDisk(path.join(dir, "test.img"), "5G");
    disk.virtio = mode === "virtio";
    await relay.start(signal);
    vm = new VM({ distDir: path.resolve(dist), mem: 1536, disk, netUrl: relay.wsUrl,
      cmdline: `TD_AGENT=1 TD_PORTRANGE=20000-29999 TD_DISK_SIZE=${disk.size} TD_DISK_NEW=1` });
    signal.addEventListener("abort", () => vm.terminate(), { once: true });
    const start = performance.now();
    const info = await vm.start(new URL("./disk-profile.mjs", import.meta.url)).ready;
    assert.equal(info.data, "disk");
    assert.ok(info.docker && info.docker !== "none");
    log("boot", { ms: performance.now() - start, ...info });
    async function run(script) {
      const { rc, output } = await vm.run("set -eu -o pipefail\n" + script);
      assert.equal(rc, 0, output);
      return output.trim();
    }
    async function measure(phase, fn) {
      await diskStats(vm);
      const t = performance.now();
      const result = await fn();
      const ms = performance.now() - t;
      log(phase, { ms, host: await diskStats(vm), result });
      return result;
    }
    async function stream(file, command) {
      const id = vm.shareFile(path.resolve(file));
      try { return await run(`tdio cat file/${id} 8388608 | ${command}`); }
      finally { vm.unshareFile(id); }
    }
    await run(`grep -q '^/dev/${disk.virtio ? "vda" : "nbd0"} /mnt/data ' /proc/mounts`);
    await measure("load", () => stream(image, "docker load -q"));
    log("image", { id: await run("docker image inspect -f '{{.Id}}' postgres:14-alpine") });
    await run("mkdir /mnt/data/pgdata");
    await measure("seed", () => stream(seed, "tar xf - -C /mnt/data/pgdata && test -f /mnt/data/pgdata/PG_VERSION && sync"));
    await measure("run", () => run("docker run -d --name pg -v /mnt/data/pgdata:/var/lib/postgresql/data -p 25432:5432 postgres:14-alpine postgres -c fsync=on -c synchronous_commit=on -c wal_sync_method=fdatasync"));
    const pg = await relay.forwardLocal(info.ip, 25432);
    const { commits } = await import("./disk-commits.mjs");
    await commits({ port: pg.host_port, signal, run, measure });
    await relay.unforward(pg.id);
    const output = await measure("shutdown", () => run("td-shutdown"));
    assert.match(output, /data disk unmounted/);
  } finally {
    await vm?.terminate();
    await relay.stop();
    if (disk) fs.closeSync(disk.fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
