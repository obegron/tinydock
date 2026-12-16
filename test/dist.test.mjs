import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { localDist, resolveDist } from "../lib/dist.mjs";

test("offline image lookup uses the package build or the exact release cache", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-dist-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { packageRoot: root, version: "2.0.0", cacheBase: path.join(root, "cache") };
  const cached = path.join(options.cacheBase, options.version);
  const build = path.join(root, "dist");
  function image(dir) {
    fs.mkdirSync(path.join(dir, "rootfs"), { recursive: true });
    for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head",
      "x86_64emu-wasm.js", "x86_64emu-wasm.wasm"]) fs.writeFileSync(path.join(dir, name), "");
  }
  image(path.join(options.cacheBase, "1.0.0"));
  fs.mkdirSync(build);
  assert.equal(localDist(options), cached);
  assert.equal(fs.existsSync(cached), false);
  image(cached);
  assert.equal(await resolveDist(options), cached);
  image(build);
  assert.equal(localDist(options), build);
  assert.equal(await resolveDist(options), build);
  assert.equal(localDist({ ...options, explicit: cached }), cached);
  await assert.rejects(resolveDist({ ...options, explicit: path.join(root, "missing") }), /no tinydock image/);
});

test("snapshot --dist overrides TD_DIST and reports a missing image offline", () => {
  const cli = path.resolve(import.meta.dirname, "../bin/tinydock.mjs");
  const result = spawnSync(process.execPath, [cli, "snapshot", "save", "unused", "--dist", "missing-image"], {
    encoding: "utf8", env: { ...process.env, TD_DIST: "other-image" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No VM image at .*missing-image.*--dist DIR/);
});
