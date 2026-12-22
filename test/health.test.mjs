import test from "node:test";
import assert from "node:assert/strict";
import { allowSlowStart } from "../lib/health.mjs";

test("health checks get time for a slow start", () => {
  const period = Healthcheck => { const config = { Healthcheck }; allowSlowStart(config); return config.Healthcheck?.StartPeriod; };
  assert.equal(period({ Test: ["CMD", "true"] }), 300e9);
  assert.equal(period({ Test: ["CMD", "true"], StartPeriod: 60e9 }), 600e9);
  assert.equal(period({ Test: ["NONE"] }), undefined);
  assert.equal(period({ Test: [] }), undefined);
  assert.equal(period(undefined), undefined);
});
