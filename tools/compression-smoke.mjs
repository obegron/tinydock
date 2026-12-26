// Exercise the real 9p transport, cancellation and snapshot boundary.
// node tools/compression-smoke.mjs DIST
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { save, restore } from "../lib/snapshot/api.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-filter-"));
// A fresh deadline per step: the slow-producer case alone takes over two minutes.
const options = (ms = 120000) => ({ docker: false, dist: process.argv[2] ?? "dist", signal: AbortSignal.timeout(ms) });
try {
  const snapshot = path.join(dir, "snapshot");
  await save(snapshot, { ...options(), exec: `set -eu -o pipefail
    tdio gzip </dev/null | tdio gunzip >/tmp/empty
    test ! -s /tmp/empty
    head -c 4194304 /dev/zero | tdio gzip >/tmp/zeros.gz
    test "$(tdio gunzip </tmp/zeros.gz | wc -c)" -eq 4194304
    if head -c 30 /tmp/zeros.gz | tdio gunzip >/dev/null; then exit 1; fi
    if tdio gunzip </tmp/zeros.gz | head -c 1 >/dev/null; then exit 1; fi
    head -c 1048577 /usr/bin/docker >/tmp/data
    tdio gzip </tmp/data >/tmp/data.gz` });
  const guest = await restore(snapshot, (({ docker, ...rest }) => rest)(options()));
  try {
    await guest.exec(`set -eu -o pipefail
      tdio gunzip </tmp/data.gz | cmp - /tmp/data
      tdio gzip </tmp/data | gunzip -c | cmp - /tmp/data`);
  } finally { await guest.close(); }
  // A producer that pauses longer than the host's 120 s idle limit: tdio
  // flushes buffered input after 1 s and keeps the stream alive with
  // empty writes, so nothing expires and the bytes still match.
  const slow = await restore(snapshot, (({ docker, ...rest }) => rest)(options(300000)));
  try {
    await slow.exec(`set -eu -o pipefail
      out=$({ echo first; sleep 2; echo second; sleep 130; echo third; } | tdio gzip | gunzip -c | tr '\\n' ' ')
      test "$out" = "first second third "`);
  } finally { await slow.close(); }
  // Leave one host stream open between requests, without an active XHR.
  await assert.rejects(save(path.join(dir, "active"), { ...options(),
    exec: "tdio post 'filter?op=gzip' </dev/null" }), /Finish guest compression streams/);
  console.log("Guest compression and snapshot checks passed");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
