import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { offerCompose, resolveCompose } from "../lib/compose.mjs";

test("Compose is downloaded once, and only the right one is kept", async t => {
  const cacheBase = fs.mkdtempSync(path.join(os.tmpdir(), "td-compose-")), body = "program";
  let asked = 0;
  const server = http.createServer((req, res) => { asked++; res.end(body); }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => { server.close(); fs.rmSync(cacheBase, { recursive: true }); });
  const release = { version: "1", url: `http://127.0.0.1:${server.address().port}`, sha256: crypto.createHash("sha256").update(body).digest("hex") };
  await assert.rejects(resolveCompose({ cacheBase, release: { ...release, sha256: "0" } }), /checksum mismatch/);
  assert.deepEqual(fs.readdirSync(cacheBase), []);
  const [one, two] = await Promise.all([resolveCompose({ cacheBase, release }), resolveCompose({ cacheBase, release })]);
  assert.equal(one, two);
  assert.equal(await resolveCompose({ cacheBase, release }), one);
  assert.equal(fs.readFileSync(one, "utf8"), body);
  assert.equal(asked, 2);
});

test("the script for the VM has no syntax errors", { skip: process.platform === "win32" }, () => {
  execFileSync("sh", ["-n"], { input: offerCompose });
  execFileSync("sh", ["-n"], { input: /<<'TINYDOCK'.*?\n(.*)\nTINYDOCK/s.exec(offerCompose)[1] });
});
