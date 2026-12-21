// Check guest SHA-1/SHA-224/SHA-256 results against the host, before and
// after changing the CPU features the emulator reports.
//
//   node tools/sha-correctness.mjs DIST [IMAGE.tar]
//
// Runs tools/shacheck.go in the guest twice: as is, and with the SHA
// instructions disabled in the Go runtime (GODEBUG=cpu.sha=off), so one run
// covers the SHA-NI path when the CPU reports it and the other the AVX2
// path. Also checks BusyBox sha256sum/sha1sum and, given a docker save
// archive, that docker load verifies it and reports its config digest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VM } from "../lib/vm.mjs";
import { Relay } from "../lib/relay.mjs";

const [dist, image] = process.argv.slice(2);
if (!dist) throw new Error("Usage: node tools/sha-correctness.mjs DIST [IMAGE.tar]");
const root = path.resolve(import.meta.dirname, "..");
const binary = path.join(root, "out", "shacheck");
execFileSync("go", ["build", "-trimpath", "-o", binary, path.join(root, "tools", "shacheck.go")],
  { env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "amd64" }, stdio: "inherit" });

// Deterministic data: a SHA-256 counter stream, 4 MiB plus an odd tail.
const size = (4 << 20) + 13;
const data = Buffer.alloc(size);
for (let i = 0, off = 0; off < size; i++, off += 32) {
  crypto.createHash("sha256").update(`tinydock-sha-${i}`).digest().copy(data, off);
}
const lengths = [...Array(301).keys(), 447, 448, 449, 511, 512, 513, 1023, 1024, 1025,
  4095, 4096, 4097, 65535, 65536, 65537, 1048575, 1048576, 1048577, size];
const hex = (alg, n) => crypto.createHash(alg).update(data.subarray(0, n)).digest("hex");
const expected = lengths.flatMap(n => [false, true].map(chunked =>
  `${n} ${chunked} ${hex("sha1", n)} ${hex("sha224", n)} ${hex("sha256", n)}`)).join("\n");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-sha-"));
const dataFile = path.join(dir, "data");
fs.writeFileSync(dataFile, data);
const relay = image ? new Relay() : undefined;
let vm, failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) failures++;
};
try {
  if (relay) await relay.start(AbortSignal.timeout(1800000));
  vm = new VM({ distDir: path.resolve(dist), mem: 1536, netUrl: relay?.wsUrl,
    cmdline: `TD_AGENT=1${image ? " TD_PORTRANGE=20000-29999" : " NODOCKER=1"}` });
  const info = await vm.start().ready;
  const run = async script => {
    const { rc, output } = await vm.run("set -eu -o pipefail\n" + script);
    assert.equal(rc, 0, output);
    return output.trim();
  };
  const ship = async (file, to) => {
    const id = vm.shareFile(file);
    try { await run(`tdio cat file/${id} 8388608 >${to}`); } finally { vm.unshareFile(id); }
  };
  await ship(binary, "/tmp/shacheck");
  await ship(dataFile, "/tmp/data");
  await run("chmod +x /tmp/shacheck");
  const flags = await run("grep -m1 '^flags' /proc/cpuinfo");
  console.log(`guest CPU reports sha_ni: ${/\bsha_ni\b/.test(flags)}`);

  const args = lengths.join(" ");
  for (const [name, env] of [["Go, default path", ""], ["Go, SHA instructions off", "GODEBUG=cpu.sha=off "]]) {
    const t = performance.now();
    const out = await run(`${env}/tmp/shacheck /tmp/data ${args}`);
    const seconds = ((performance.now() - t) / 1000).toFixed(1);
    const want = expected.split("\n").map(l => l.split(" ")), got = out.split("\n").map(l => l.split(" "));
    const wrong = ["sha1", "sha224", "sha256"].map((alg, k) =>
      `${alg} ${want.filter((w, i) => got[i]?.[k + 2] !== w[k + 2]).length}/${want.length}`);
    check(name, out === expected, out === expected ? `${lengths.length * 6} digests in ${seconds} s`
      : `wrong digests: ${wrong.join(", ")}`);
  }
  for (const [tool, alg] of [["sha256sum", "sha256"], ["sha1sum", "sha1"]]) {
    for (const n of [0, 55, 56, 64, 1048577, size]) {
      const got = (await run(`head -c ${n} /tmp/data | ${tool}`)).split(/\s+/)[0];
      check(`BusyBox ${tool}, ${n} bytes`, got === hex(alg, n), got === hex(alg, n) ? "" : got);
    }
  }
  if (image) {
    assert.ok(info.docker && info.docker !== "none", "Docker did not start");
    const manifest = JSON.parse(execFileSync("tar", ["-xOf", image, "manifest.json"]));
    const want = "sha256:" + path.basename(manifest[0].Config);
    const tag = manifest[0].RepoTags[0];
    const id = vm.shareFile(path.resolve(image));
    const t = performance.now();
    try { await run(`tdio cat file/${id} 8388608 | docker load -q >/dev/null`); } finally { vm.unshareFile(id); }
    const seconds = ((performance.now() - t) / 1000).toFixed(1);
    const got = await run(`docker image inspect -f '{{.Id}}' ${tag}`);
    check(`docker load ${tag}`, got === want, `${got} in ${seconds} s`);
  }
} finally {
  await vm?.terminate();
  await relay?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
