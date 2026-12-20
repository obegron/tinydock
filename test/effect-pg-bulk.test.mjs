import assert from "node:assert/strict";
import test from "node:test";
import { bulk } from "../tools/effect-pg/bulk.mjs";

test("bulk probe balances all six orders and separates both transactions", async t => {
  const results = [], paths = [];
  let notify, now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(console, "log", line => results.push(JSON.parse(line)));
  const sql = { listen(channel, callback) {
    assert.equal(channel, "td_bulk");
    notify = callback;
  } };
  await bulk(sql, async (guest, script) => {
    paths.push(guest ? "guest" : script.includes("EXECUTE stmt") ? "server" : "forwarded");
    now += 100;
    notify("write");
    now += 12;
    notify("write_end");
    now += 40;
    notify("retry");
    now += 8;
    notify("retry_end");
    return "201|201|t\n201|201|t\n";
  }, "201", "6");
  assert.equal(results.length, 18);
  assert.deepEqual(results.map(row => row.path), paths);
  const orders = new Set();
  for (let i = 0; i < results.length; i += 3) {
    const order = results.slice(i, i + 3).map(row => row.path);
    assert.deepEqual([...order].sort(), ["forwarded", "guest", "server"]);
    orders.add(order.join(","));
  }
  assert.equal(orders.size, 6);
  for (const result of results) {
    assert.equal(result.writeMs, 12);
    assert.equal(result.retryMs, 8);
  }
});

test("bulk probe rejects invalid sizes and a corrupted retry", async () => {
  const sql = { listen() {} };
  await assert.rejects(bulk(sql, null, "65537"), /Expected 1-65536 IDs/);
  await assert.rejects(bulk(sql, null, "201", "0"), /Expected 1-30 rounds/);
  await assert.rejects(bulk(sql, async () => "201|201|t\n201|201|f\n", "201", "1"), assert.AssertionError);
});
