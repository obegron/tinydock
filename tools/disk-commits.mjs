import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export async function commits({ port, signal, run, measure }) {
  // Time each statement on the host, using one TCP connection per batch.
  function query(sql) {
    return new Promise((resolve, reject) => {
      const client = execFile("psql", ["-XwqAt", "-h", "127.0.0.1", "-p", String(port),
        "-U", "test", "-d", "test", "-v", "ON_ERROR_STOP=1"], {
        signal, timeout: 60000,
        env: { PATH: process.env.PATH, LC_ALL: "C", PGPASSWORD: "test", PGSSLMODE: "disable" },
      }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
      client.stdin.on("error", err => { if (err.code !== "EPIPE") reject(err); });
      client.stdin.end(sql + "\n");
    });
  }
  await measure("ready", async () => {
    for (let i = 0; ; i++) {
      try {
        const settings = await query("SHOW fsync; SHOW synchronous_commit; SHOW wal_sync_method;");
        assert.equal(settings, "on\non\nfdatasync");
        return settings;
      } catch (e) {
        if (e.code !== 2 || i >= 45) throw e;
        if (await run("docker inspect -f '{{.State.Running}}' pg") !== "true")
          throw new Error(await run("docker logs pg 2>&1 | tail -20"));
        await sleep(500, undefined, { signal });
      }
    }
  });
  const insert = "INSERT INTO bench VALUES (repeat('x', 256));";
  await query("CREATE TABLE bench (v text); CHECKPOINT;\n" + (insert + "\n").repeat(10));
  for (let trial = 1; trial <= 3; trial++) {
    for (const [phase, sql] of [["select", "SELECT 1;"], ["commit", insert]]) {
      await measure(phase, async () => {
        const out = await query("SELECT 1;\n\\timing on\n" + (sql + "\n").repeat(100));
        const times = Array.from(out.matchAll(/^Time: ([0-9.]+) ms/gm), m => Number(m[1])).sort((a, b) => a - b);
        assert.equal(times.length, 100, out.slice(0, 100));
        return { trial, count: times.length, medianMs: (times[49] + times[50]) / 2, p95Ms: times[94], maxMs: times.at(-1) };
      });
    }
  }
  assert.equal(await query("SELECT count(*) FROM bench;"), "310");
}
