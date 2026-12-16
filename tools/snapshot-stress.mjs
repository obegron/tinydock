// Exercise publication races, interrupted copies, and independent restores.
// Pass a trusted, disposable format 3 snapshot only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { storageCommand } from "../lib/snapshot/transfer.mjs";

const [source, command, repetitions = "5"] = process.argv.slice(2);
const runs = Number(repetitions);
if (!source || !command || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error("Usage: node tools/snapshot-stress.mjs DIR 'guest command with stable output' [RUNS]");
}
const cli = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-stress-"));
const signal = new AbortController().signal;
const store = (...args) => storageCommand(args, "", signal);
const samples = [];
try {
  const { id, revision, verifiedBytes } = await store("verify", source);
  let expected;
  for (let i = 0; i < runs; i++) {
    const dir = path.join(root, String(i));
    fs.mkdirSync(dir);
    const copy = dir + "/copy";
    const layout = "oci-layout://" + dir + "/layout";
    const cancel = new AbortController();
    const interrupted = storageCommand(["copy", source, copy], "", cancel.signal);
    // Let file streams start before cancelling. Never race this against a timer alone.
    const poll = setInterval(() => {
      const partial = fs.readdirSync(dir).find(n => n.startsWith("copy.partial-"));
      if (partial && fs.statSync(path.join(dir, partial, "state"), { throwIfNoEntry: false })?.size) {
        cancel.abort();
      }
    }, 1);
    try { await assert.rejects(interrupted, /abort/i); }
    finally { clearInterval(poll); }
    assert.deepEqual(fs.readdirSync(dir), []);
    const start = performance.now();
    const saved = await store("copy", source, layout);
    assert.equal(saved.id, id);
    const copied = performance.now();
    const results = await Promise.allSettled([store("copy", layout, copy), store("copy", layout, copy)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.match(results.find(r => r.status === "rejected").reason.message, /Destination exists/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["copy", "layout"]);
    assert.equal((await store("verify", copy)).revision, revision);
    const ready = performance.now();
    const output = execFileSync(process.execPath, [cli, "restore", copy, "--exec", command],
      { encoding: "utf8", timeout: 90000, stdio: ["ignore", "pipe", "inherit"] });
    const finished = performance.now();
    assert.ok(output.trim(), "Expected non-empty output");
    expected ??= output;
    assert.equal(output, expected);
    samples.push({ exportMs: Math.round(copied - start), raceAndVerifyMs: Math.round(ready - copied),
      restoreAndExitMs: Math.round(finished - ready) });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal((await store("verify", source)).revision, revision);
  console.log(JSON.stringify({ runs, verifiedBytes, samples }, null, 2));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
