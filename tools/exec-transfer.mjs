// node tools/compression-postgres.mjs DIST pg.tar seed.tar --capture DIR
// node tools/exec-transfer.mjs DIST DIR [ROUNDS] [--paired|--statements]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { restore } from "../lib/snapshot/api.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true, options: { paired: { type: "boolean" }, statements: { type: "boolean" } },
});
const [dist, snapshot, count = "3"] = positionals;
const rounds = Number(count);
if (!snapshot || positionals.length > 3 || (values.paired && values.statements) ||
    !Number.isSafeInteger(rounds) || rounds < 1)
  throw new Error("Expected DIST DIR [ROUNDS] [--paired|--statements]");
const exec = promisify(execFile);
const signal = AbortSignal.timeout(900000);
const dump = "pg_dump -U test -t sample test";
const hash = data => createHash("sha256").update(data).digest("hex");
const cases = [
  ["agent", "true"],
  ["guest CLI", "docker --version"],
  ["guest exec", "docker exec pg true"],
  ["guest copy", "cat /tmp/io/data.sql >/tmp/out", "/tmp/out"],
  ["exec stdout", "docker exec pg cat /io/data.sql >/tmp/out", "/tmp/out"],
  ["guest exec -i", "docker exec -i pg true </dev/null"],
  ["exec stdin", "docker exec -i pg sh -c 'cat >/io/in' </tmp/data.sql", "/tmp/io/in"],
  ["host exec", ["true"]],
  ["host stdout", ["cat", "/io/data.sql"]],
  ["schema only", "docker exec pg pg_dump -U test -s -t sample test >/dev/null"],
  ["dump direct", `docker exec pg sh -c '${dump} >/io/direct'`, "/tmp/io/direct"],
  ["dump stdout", `docker exec pg sh -c '${dump}' >/tmp/stdout`, "/tmp/stdout"],
  ["COPY direct", `docker exec pg sh -c 'psql -X -U test -v ON_ERROR_STOP=1 -c "COPY sample TO STDOUT" >/io/rows'`],
];

for (let round = 0; round < rounds; round++) {
  const guest = await restore(snapshot, { dist, signal, autoForward: false });
  try {
    const run = script => guest.exec("set -eu -o pipefail\n" + script);
    const docker = args => exec("docker", ["--host", guest.dockerHost, "exec", "pg", ...args],
      { encoding: "buffer", maxBuffer: 8 << 20, signal });
    const bytes = Number(await run("wc -c </tmp/data.sql"));
    const expected = (await run("sha256sum /tmp/data.sql")).split(" ")[0];
    assert.ok(bytes > 0);
    // Warm both clients, then rotate the order to spread periodic work.
    await run("docker exec pg true");
    await docker(["true"]);
    if (values.statements) {
      // Only pg_dump's session logs statements. Run this separately because
      // logging itself adds work. The snapshot contains a fresh test database.
      const start = performance.now();
      await run(`docker exec -e PGOPTIONS=-clog_min_duration_statement=0 pg ${dump} >/tmp/profile`);
      const ms = Math.round(performance.now() - start);
      const logs = await run("docker logs pg 2>&1");
      const statements = Array.from(logs.matchAll(/duration: ([\d.]+) ms\s+statement: ([^\n]+)/g),
        ([, duration, query]) => ({ ms: Number(duration), query: query.slice(0, 100) }));
      assert.ok(statements.some(s => s.query.startsWith("COPY ")), "No COPY timing in PostgreSQL log");
      const statementMs = statements.reduce((sum, s) => sum + s.ms, 0);
      console.log(JSON.stringify({ round: round + 1, ms, statementMs, count: statements.length,
        slowest: statements.sort((a, b) => b.ms - a.ms).slice(0, 6) }));
      continue;
    }
    if (values.paired) {
      // Hold the executable and redirections constant. Only input size changes.
      await run(": >/tmp/io/empty");
      const paths = [
        ["guest stdout", file => `docker exec pg cat /io/${file} >/tmp/out`, "/tmp/out"],
        ["guest stdin", file => `docker exec -i pg sh -c 'cat >/io/in' </tmp/io/${file}`, "/tmp/io/in"],
        ["host stdout", file => ["cat", "/io/" + file]],
      ];
      for (const [label, command, target] of paths) {
        const times = {};
        for (const file of round % 2 ? ["data.sql", "empty"] : ["empty", "data.sql"]) {
          const start = performance.now();
          const output = target ? await run(command(file)) : (await docker(command(file))).stdout;
          times[file] = Math.round(performance.now() - start);
          const digest = target ? (await run(`sha256sum ${target}`)).split(" ")[0] : hash(output);
          assert.equal(digest, file === "empty" ? hash("") : expected);
        }
        console.log(JSON.stringify({ round: round + 1, label, bytes, baselineMs: times.empty,
          ms: times["data.sql"], extraMs: times["data.sql"] - times.empty }));
      }
      continue;
    }
    const offset = Math.floor(cases.length * round / rounds);
    for (const [label, command, file] of [...cases.slice(offset), ...cases.slice(0, offset)]) {
      if (file) await run(`rm -f ${file}`);
      const start = performance.now();
      const output = Array.isArray(command) ? (await docker(command)).stdout : await run(command);
      const ms = Math.round(performance.now() - start);
      if (label === "COPY direct") await run('test "$(wc -l </tmp/io/rows)" -eq 25000');
      if (label === "host stdout") assert.equal(hash(output), expected);
      if (file) {
        if (label.startsWith("dump ")) {
          // pg_dump randomizes the psql restriction key each time.
          await run(`test "$(wc -c <${file})" -eq ${bytes}`);
        } else assert.equal((await run(`sha256sum ${file}`)).split(" ")[0], expected);
      }
      console.log(JSON.stringify({ round: round + 1, label, ms, fixtureBytes: bytes }));
    }
  } finally { await guest.close(); }
}
