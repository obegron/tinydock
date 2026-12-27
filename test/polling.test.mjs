import assert from "node:assert/strict";
import { test } from "node:test";
import { Polling } from "../lib/polling.mjs";

const command = Cmd => Buffer.from(JSON.stringify({ Cmd, AttachStdout: true }));

test("a command that fails again and again gets pauses, others do not", async () => {
  let time = 0, ids = 0;
  const pauses = [], polling = new Polling({ now: () => time, wait: async ms => { pauses.push(ms); time += ms; } });
  const run = async (container, body, took, ExitCode) => {
    pauses.length = 0;
    await polling.before(container, body);
    const id = `e${++ids}`;
    polling.created(container, body, id);
    time += took;
    polling.inspected(id, { Running: true, ExitCode: null });
    polling.inspected(id, { Running: false, ExitCode });
    time += 100;
    return pauses[0] ?? 0;
  };
  const check = command(["sh", "-c", "nc -z localhost 5432"]);
  assert.deepEqual([await run("db", check, 500, 1), await run("db", check, 500, 1), await run("db", check, 500, 1)], [0, 0, 1400]);
  assert.equal(await run("db", check, 5000, 1), 1400);
  assert.equal(await run("db", check, 40, 1), 1900); // at most 2 s after the last one
  assert.equal(await run("db", check, 40, 1), 20); // hardly any for a fast one
  assert.equal(await run("web", check, 500, 1), 0); // another container
  assert.equal(await run("db", command(["psql"]), 500, 1), 0); // another command
  assert.equal(await run("db", check, 40, 0), 0); // the port is open
  for (let i = 0; i < 5; i++) assert.equal(await run("db", check, 500, 0), 0); // success never waits
  await run("db", check, 500, 1);
  time += 60000;
  await run("db", check, 500, 1);
  assert.equal(await run("db", check, 500, 1), 0); // the first failure was long ago
  await polling.before("db", Buffer.from("no JSON"));
  polling.created("db", Buffer.from("no JSON"), "x");
  polling.inspected("unknown", { Running: false, ExitCode: 1 });
});
