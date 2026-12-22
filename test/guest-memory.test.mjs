import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HEAP_GUEST_MEM, MAX_GUEST_MEM } from "../lib/dist.mjs";
import { save } from "../lib/index.mjs";

test("snapshots refuse guests whose RAM can leave the WASM heap", async () => {
  const dir = path.join(os.tmpdir(), "tinydock-too-large-" + process.pid);
  await assert.rejects(save(dir, { mem: HEAP_GUEST_MEM + 1 }), /from 64 to 3072 for a snapshot/);
});

test("--mem is checked against the limit before anything is downloaded", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-mem-"));
  try {
    for (const mem of [MAX_GUEST_MEM + 1, 63, "2g"]) {
      const run = spawnSync(process.execPath, ["bin/tinydock.mjs", "--no-console", "--mem", String(mem)],
        { cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30000,
          env: { ...process.env, HOME: home, USERPROFILE: home } });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /--mem must be a whole number of MiB from 64 to 8192/);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
