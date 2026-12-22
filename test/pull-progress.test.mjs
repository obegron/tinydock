import assert from "node:assert/strict";
import test from "node:test";
import { importReporter } from "../lib/fast-pull.mjs";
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
  assert.match(p.summary().text, /Extracting 3 layers \(16\.0 MiB\)/);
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

test("copying into the VM and extracting report bytes per layer", () => {
  const p = new PullProgress(), events = [];
  const layers = [{ id: "r1", diff: "d1", size: 1000 }, { id: "r2", diff: "d2", size: 3000 }, { id: "r3", diff: "d3", size: 512 }];
  for (const { id } of layers) p.update({ status: "Download complete", id });
  const report = importReporter(layers, e => { events.push(e); p.update(e); });
  assert.deepEqual([p.summary().phase, p.summary().fraction], ["copying", 0]);
  report.copied(512 + 500);
  assert.equal(p.summary().fraction, 500 / 4512);
  // Layer 1 ends at 512 + 1024 with padding; layer 2 starts after its header.
  report.copied(512 + 1024 + 512 + 1500);
  assert.deepEqual(p.layers().map(l => [l.id, l.state, l.fraction]), [["r1", "copied", null], ["r2", "copying", 0.5], ["r3", "downloaded", null]]);
  report.copied(1 << 20);
  assert.equal(p.summary().fraction, 1);
  report.loading("not json");
  // Layer 1 is already in the VM, so Docker starts with layer 2.
  report.loading('{"status":"Loading layer","progressDetail":{"current":1500,"total":3000},"id":"d2"}');
  assert.deepEqual([p.summary().phase, p.summary().fraction], ["extracting", 2500 / 4512]);
  assert.match(p.summary().text, /Extracting layer 2 of 3/);
  assert.deepEqual(p.layers().map(l => l.state), ["done", "extracting", "copied"]);
  report.loading('{"status":"Loading layer","progressDetail":{"current":512,"total":512},"id":"d3"}');
  assert.equal(p.summary().fraction, 1);
  assert.equal(events.at(-1).id, "r3");
  // A failed import restarts as a pull inside the VM.
  p.update({ status: "tinydock: host pull failed (x), pulling inside the VM" });
  assert.deepEqual([p.summary().phase, p.summary().text], ["resolving", "Pulling inside the VM"]);
});
