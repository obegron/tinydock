import { X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { test } from "node:test";
import { clockAction, parseClock } from "../lib/clock.mjs";

test("times for the clock", () => {
  assert.deepEqual(parseClock("2026-12-28"), { to: Date.UTC(2026, 11, 28) });
  assert.deepEqual(parseClock("2026-12-28 23:59:50"), { to: Date.UTC(2026, 11, 28, 23, 59, 50) });
  assert.deepEqual(parseClock("2026-12-28T00:30 +01:00"), { to: Date.UTC(2026, 11, 27, 23, 30) });
  assert.deepEqual(parseClock("+1d12h"), { by: 129600000 });
  assert.deepEqual(parseClock("-90s"), { by: -90000 });
  assert.deepEqual(parseClock("now"), { to: "now" });
  for (const wrong of ["", "3d", "+3", "2026-02-31", "2026-12-28 25:00", "tomorrow"]) assert.equal(parseClock(wrong), undefined, wrong);
});

test("later changes begin where the clock is, and new VMs get it", async () => {
  let kept;
  const vm = { setClock: async offset => { vm.clockOffset = offset; } }, clock = clockAction(() => [vm], offset => { kept = offset; });
  assert.equal((await clock({})).offset, 0);
  await clock({ by: "86400000" });
  assert.equal((await clock({ by: "3600000" })).offset, 90000000);
  assert.equal(kept, 90000000);
  assert.ok(Math.abs(Date.parse((await clock({ to: String(Date.UTC(2027, 0, 1)) })).time) - Date.UTC(2027, 0, 1)) < 50);
  await assert.rejects(clock({ to: String(Date.UTC(2100, 0, 1)) }), /from 2001 to 2099/);
  assert.equal((await clock({ to: "now" })).offset, 0);
  assert.equal(kept, 0);
});

test("certificates of the fake internet are valid whenever the clock can be set", () => {
  const { Certificates } = createRequire(import.meta.url)("../lib/sink-certificates.cjs"), all = new Certificates();
  for (const pem of [all.ca, all.for("pay.example").cert]) {
    const { validFrom, validTo } = new X509Certificate(pem);
    assert.ok(Date.parse(validFrom) <= Date.UTC(2001, 8, 10));
    assert.equal(Date.parse(validTo), Date.UTC(2100, 0, 1));
  }
});
