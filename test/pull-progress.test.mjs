import assert from "node:assert/strict";
import test from "node:test";
import { PullProgress } from "../lib/web/pull-progress.mjs";

test("fast pull progress counts bytes, then shows the import into the VM without a fraction", () => {
  const p = new PullProgress();
  assert.equal(p.summary().phase, "resolving");
  p.update({ status: "Pulling from library/nginx", id: "alpine" });
  for (const id of ["a", "b"]) p.update({ status: "Pulling fs layer", id });
  assert.equal(p.summary().fraction, 0);
  p.update({ status: "Downloading", id: "a", progressDetail: { current: 1 << 20, total: 4 << 20 } });
  // Layer b has no size yet: count layers, not bytes.
  assert.deepEqual([p.summary().phase, p.summary().fraction], ["downloading", 0]);
  p.update({ status: "Downloading", id: "b", progressDetail: { current: 0, total: 4 << 20 } });
  assert.equal(p.summary().fraction, 1 / 8);
  assert.match(p.summary().text, /Downloading 0 of 2 layers · 1\.0 MiB of 8\.0 MiB/);
  // A third layer announcing its size later does not move the bar backwards.
  p.update({ status: "Downloading", id: "c", progressDetail: { current: 0, total: 8 << 20 } });
  assert.equal(p.summary().fraction, 1 / 8);
  p.update({ status: "Download complete", id: "c" });
  p.update({ status: "Download complete", id: "a" });
  assert.equal(p.update({ status: "Download complete", id: "b" }), true, "phase change");
  assert.equal(p.summary().phase, "downloaded");
  for (const id of ["a", "b", "c"]) p.update({ status: "Extracting", id });
  assert.deepEqual([p.summary().phase, p.summary().fraction], ["importing", null]);
  assert.match(p.summary().text, /Importing 3 layers into the VM \(16\.0 MiB\)/);
  for (const id of ["a", "b", "c"]) p.update({ status: "Pull complete", id });
  assert.equal(p.summary().text, "Pulled 3 layers");
  p.update({ status: "Status: Downloaded newer image for nginx:alpine" });
  assert.deepEqual([p.summary().phase, p.summary().text], ["done", "Downloaded newer image for nginx:alpine"]);
});

test("in-VM pull progress reports extraction bytes and cached layers", () => {
  const p = new PullProgress();
  p.update({ status: "Already exists", id: "base" });
  p.update({ status: "Pulling fs layer", id: "top" });
  p.update({ status: "Waiting", id: "top" });
  p.update({ status: "Downloading", id: "top", progressDetail: { current: 500, total: 1000 } });
  assert.deepEqual([p.summary().done, p.summary().layers], [1, 2]);
  p.update({ status: "Verifying Checksum", id: "top" });
  p.update({ status: "Download complete", id: "top" });
  p.update({ status: "Extracting", id: "top", progressDetail: { current: 250, total: 1000 } });
  assert.deepEqual([p.summary().phase, p.summary().fraction], ["extracting", 0.25]);
  p.update({ status: "Pull complete", id: "top" });
  assert.equal(p.summary().phase, "done");
});
