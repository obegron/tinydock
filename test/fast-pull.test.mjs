import test from "node:test";
import assert from "node:assert/strict";
import { retry } from "../lib/fast-pull.mjs";

test("a download survives short network problems, but not a permanent one", async () => {
  let calls = 0;
  assert.equal(await retry(async () => { if (++calls < 3) throw new Error("reset"); return "ok"; }, undefined, 1), "ok");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error("down"); }, undefined, 1), /down/);
  assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw Object.assign(new Error("404"), { permanent: true }); }, undefined, 1), /404/);
  assert.equal(calls, 1);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 20);
  await assert.rejects(retry(async () => { throw new Error("down"); }, cancel.signal, 60000), { name: "AbortError" });
});
