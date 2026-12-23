// Run tools/cpucheck.c natively (to validate the expected values against
// real hardware) and in the guest, before and after emulator CPU changes.
//
//   node tools/cpu-correctness.mjs DIST [--jit[=OPTIONS JSON]]
//
// --jit translates every piece of guest code of programs before it runs the
// first time. For OPTIONS see jit/driver.cjs in the emulator's folder.
//
// Needs gcc on an x86-64 host with AVX2 and AES. Exits 1 on any guest failure.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VM } from "../lib/vm.mjs";

const [dist, option] = process.argv.slice(2);
const jit = /^--jit(?:=(.*))?$/.exec(option ?? "");
if (!dist) throw new Error("Usage: node tools/cpu-correctness.mjs DIST");
const root = path.resolve(import.meta.dirname, "..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "td-cpucheck-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const binary = path.join(work, "cpucheck");
execFileSync("gcc", ["-O2", "-static", "-mavx2", "-maes", "-mpclmul", "-mno-red-zone", "-o", binary, path.join(root, "tools", "cpucheck.c")], { stdio: "inherit" });
const native = execFileSync(binary, { encoding: "utf8" }).trim();
console.log(`host:  ${native.split("\n").at(-1)}`);
assert.match(native, /^0 of \d+ checks failed$/m, "the reference values disagree with this host CPU");

const digest = output => output.split("\n").find(line => line.startsWith("digest "));
assert.ok(digest(native));

const vm = new VM({ distDir: path.resolve(dist), mem: 512, cmdline: "TD_AGENT=1 NODOCKER=1", jit: !!jit });
vm.on("log", message => console.log(message));
let rc;
try {
  await vm.start().ready;
  const id = vm.shareFile(binary);
  try {
    const copied = await vm.run(`tdio cat file/${id} 8388608 >/tmp/cpucheck && chmod +x /tmp/cpucheck`);
    assert.equal(copied.rc, 0, copied.output);
  } finally { vm.unshareFile(id); }
  if (jit) await vm.jit({ eager: 1, ...JSON.parse(jit[1] ?? "{}") });
  const result = await vm.run("/tmp/cpucheck");
  const report = await vm.jit();
  rc = result.rc;
  const lines = result.output.trim().split("\n");
  for (const line of lines.slice(0, -1).slice(0, 40)) console.log("  " + line);
  if (lines.length > 41) console.log(`  ... ${lines.length - 41} more`);
  console.log(`guest: ${lines.at(-1)}`);
  // Runs in the guest only, where the check is root.
  if (!/^200 page-crossing faults checked/m.test(result.output)) {
    console.log("  the page-crossing faults were not checked");
    rc = 1;
  }
  if (digest(result.output) !== digest(native)) {
    console.log(`  host  ${digest(native)}\n  guest ${digest(result.output)}`);
    rc = 1;
  }
  if (jit) {
    console.log("jit:   " + JSON.stringify(report));
    if (!report.regions || report.errors) rc = 1;
  }
} finally {
  await vm.terminate();
}
process.exit(rc === 0 ? 0 : 1);
