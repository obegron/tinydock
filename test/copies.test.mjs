import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Copies } from "../lib/snapshot/copies.mjs";

test("copies start, stop, and keep the reason when they fail", { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-copies-")), program = path.join(dir, "p.mjs");
  fs.writeFileSync(program, `process.on("disconnect", () => process.exit());
    process.once("message", ({ dir, jit }) => dir === "bad" ? process.send({ error: "no memory" }, () => process.exit(1)) : process.send({ state: "running", name: dir + jit }));`);
  const copies = new Copies({ jit: true }, program);
  t.after(() => { copies.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const until = async done => { while (!done(copies.list())) await once(copies, "change"); };
  copies.start("app");
  assert.equal(copies.list()[0].state, "starting");
  copies.start("bad");
  await until(([a, b]) => a.state === "running" && b.state === "ended");
  assert.deepEqual(copies.list(), [{ id: 1, dir: "app", state: "running", name: "apptrue" }, { id: 2, dir: "bad", state: "ended", error: "no memory" }]);
  copies.stop(2);
  copies.stop(1);
  await until(list => !list.length);
});
