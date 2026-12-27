import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hostPaths } from "../lib/host-paths.mjs";
import { shareAction } from "../lib/shared-folder.mjs";
import { slowScript, wrongSlow } from "../lib/slow.mjs";

test("only plain values reach the script of tinydock slow", () => {
  for (const good of [{}, { network: "200ms", loss: "0.5%", rate: "10mbit" }, { disk: "1.5s" }, { disk: "fail" }]) assert.equal(wrongSlow(good), undefined);
  for (const bad of [{ network: "200" }, { network: "1ms; reboot" }, { loss: "5" }, { loss: "101%" }, { rate: "0mbit" }, { disk: "61s" }, { disk: "broken" }]) assert.match(wrongSlow(bad), /must be/);
  assert.throws(() => slowScript("web; reboot", {}), /not a container's name/);
  assert.match(slowScript("web", { network: "1.5s", loss: "5%" }), /netem delay 1500ms loss 5% \|\|/);
  assert.match(slowScript("web", { disk: "100ms" }), /delay_enter=100000 /);
});

test("the scripts have no syntax errors", { skip: process.platform === "win32" }, () => {
  for (const options of [{}, { off: true }, { network: "1ms", disk: "1ms" }, { disk: "fail" }]) execFileSync("sh", ["-n"], { input: slowScript("web", options) });
});

test("a folder is shared while the VM runs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-share-")), steps = [];
  let shared, works = true;
  const vm = { shareDir: undefined, setShare: async dir => { vm.shareDir = dir; }, run: async () => { steps.push(vm.shareDir); return works ? { rc: 0 } : { rc: 1, output: "no" }; } };
  const share = shareAction(() => [vm], dir => { shared = dir; }), map = hostPaths(() => shared), mount = () => { const config = { HostConfig: { Mounts: [{ Type: "bind", Source: dir }] } }; return map(config) ?? config.HostConfig.Mounts[0].Source; };
  try {
    assert.match(mount(), /Nothing is shared yet/);
    works = false;
    await assert.rejects(share({ dir }), /cannot share the folder/);
    assert.equal(vm.shareDir, undefined);
    works = true;
    assert.deepEqual(await share({ dir }), { shareDir: dir });
    assert.equal(mount(), "/mnt/host");
    await assert.rejects(share({ dir: os.tmpdir() }), /already/);
    await assert.rejects(share({ dir: path.join(dir, "no") }), /is not a folder/);
    await share({ off: "1" });
    assert.match(mount(), /Nothing is shared yet/);
  } finally { fs.rmdirSync(dir); }
});
