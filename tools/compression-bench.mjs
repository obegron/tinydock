// Compare guest gzip with a private host share or the streaming 9p filter.
// node tools/compression-bench.mjs DIST [--stream]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { VM } from "../lib/vm.mjs";

const distDir = path.resolve(process.argv[2] || "dist");
const stream = process.argv.includes("--stream");
const dir = stream ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), "td-gzip-"));
let vm;
const timeout = setTimeout(() => vm?.terminate(), 180000);
async function run(command) {
  const { rc, output } = await vm.run("set -eu\n" + command);
  assert.equal(rc, 0, output);
  return output.trim();
}

try {
  vm = new VM({ distDir, mem: 1024, shareDir: dir, cmdline: "TD_AGENT=1 NODOCKER=1" + (stream ? "" : " TD_SHARE=1") }).start();
  await vm.ready;
  if (!stream) await run("mountpoint -q /mnt/host");
  for (const kib of [64, 4096]) {
    await run(`head -c ${kib * 1024} /usr/bin/docker >/tmp/raw
      test "$(wc -c </tmp/raw)" -eq ${kib * 1024}
      gzip -6c </tmp/raw >/tmp/packed`);
    for (const mode of ["gzip", "gunzip"]) {
      const compress = mode === "gzip";
      const src = compress ? "raw" : "packed";
      for (let trial = 1; trial <= 3; trial++) {
        const name = `${kib}-${mode}-${trial}`;
        const guest = async () => {
          await run(`${compress ? "gzip -6c" : "gunzip -c"} </tmp/${src} >/tmp/guest`);
        };
        const host = async () => {
          if (stream) return run(`tdio ${mode} </tmp/${src} >/tmp/host`);
          await run(`cat /tmp/${src} >/mnt/host/${name}`);
          const input = fs.readFileSync(path.join(dir, name));
          const output = compress ? gzipSync(input, { level: 6 }) : gunzipSync(input, { maxOutputLength: kib * 1024 });
          fs.writeFileSync(path.join(dir, name + ".out"), output);
          await run(`cat /mnt/host/${name}.out >/tmp/host`);
        };
        const result = { kib, mode, trial, stream };
        for (const op of trial % 2 ? [guest, host] : [host, guest]) {
          const cpu = process.cpuUsage();
          const start = performance.now();
          await op();
          result[op.name + "Ms"] = Math.round(performance.now() - start);
          const { user, system } = process.cpuUsage(cpu);
          result[op.name + "CpuMs"] = Math.round((user + system) / 1000);
        }
        result.processPeakKiB = process.resourceUsage().maxRSS;
        // Verify both outputs outside the timed region. Gzip encodings can differ.
        for (const file of ["guest", "host"]) {
          if (compress) await run(`gunzip -c </tmp/${file} >/tmp/check`);
          await run(`cmp /tmp/raw /tmp/${compress ? "check" : file}`);
          result[file + "Bytes"] = Number(await run(`wc -c </tmp/${file}`));
        }
        console.log(JSON.stringify(result));
      }
    }
  }
} finally {
  clearTimeout(timeout);
  await vm?.terminate();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}
