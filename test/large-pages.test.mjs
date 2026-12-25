import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const run = (env, code) => execFileSync(process.execPath, ["--input-type=module", "-e",
  `import { largePages } from ${JSON.stringify(new URL("../lib/large-pages.mjs", import.meta.url).href)};\n${code}`],
  { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });

// "hg" in a mapping's flags: it asks for large pages.
const code = `import fs from "node:fs";
const memory = new WebAssembly.Memory({ initial: 1024, maximum: 65536 });
const flags = () => fs.readFileSync("/proc/self/smaps", "utf8").split("\\n").filter(line => /^VmFlags:.* hg( |$)/.test(line)).length;
const before = flags(), done = largePages(memory.buffer);
new Uint8Array(memory.buffer).fill(1);
console.log(JSON.stringify({ done, more: flags() - before }));`;
const large = process.platform === "linux" && !!process.getBuiltinModule("node:ffi") && fs.existsSync("/sys/kernel/mm/transparent_hugepage/enabled");

test("asks Linux for large pages, without a warning", { skip: !large }, () => {
  assert.deepEqual(JSON.parse(run({ TINYDOCK_LARGE_PAGES: "" }, code)), { done: true, more: 1 });
});

test("does nothing where it cannot ask", () => {
  assert.equal(run({ TINYDOCK_LARGE_PAGES: "0" }, "console.log(largePages(new ArrayBuffer(8)))").trim(), "false");
  assert.equal(run({}, "process.getBuiltinModule = () => undefined;\nconsole.log(largePages(new ArrayBuffer(8)))").trim(), "false");
});
