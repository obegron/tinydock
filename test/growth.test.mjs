import assert from "node:assert/strict";
import { test } from "node:test";
import { describeGrowth, growth } from "../lib/growth.mjs";

const id = "a".repeat(64);
const report = values => `@containers ${JSON.stringify([{ Id: id, Names: ["/api"] }])}\n`
  + values.map((lines, i) => `@sample ${100 + i * 10}.5\n${lines.join("\n")}\n`).join("") + "@end\n";
const ten = Array.from({ length: 10 }, (_, i) => i);

test("tells what grows, and when it is full", () => {
  const found = growth(report(ten.map(i => [`${id} tmpfs:/var/log/my app ${i * 1048576} ${20 * 1048576}`, `${id} connections ${5 + i} max`, `${id} threads 7 100`])));
  assert.deepEqual(found, [
    { container: "api", what: "tmpfs:/var/log/my app", first: 0, last: 9 * 1048576, limit: 20 * 1048576, perMinute: 6 * 1048576, fullIn: 110 },
    { container: "api", what: "connections", first: 5, last: 14, limit: undefined, perMinute: 6, fullIn: undefined }]);
  const text = describeGrowth(found, rows => rows.map(row => row.join("|")).join("\n"), ms => `${ms / 1000} s`, "one");
  assert.match(text, /api\|tmpfs \/var\/log\/my app\|0 KiB\|9.0 MiB\|\+6.0 MiB\|20 MiB\|110 s/);
});

test("what is filled once or goes up and down is no leak", () => {
  assert.deepEqual(growth(report(ten.map(i => [`${id} memory ${i < 3 ? 1e6 : 9e7} 100000000`, `${id} connections ${i % 2 ? 9 : 2} max`, `- memory ${1e8 - i * 1e6} 1000000000`]))), []);
});

test("a report that was cut off is an error", () => assert.throws(() => growth("@containers []\n@sample 1.0\n"), /not complete/));
