import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// Generate literal SQL once per connection, outside both timing windows.
// With psql's default FETCH_COUNT, gexec receives the entire result before
// executing its first row (the start notification).
function workload(rows, server) {
  const commands = server
    ? `DO $$ DECLARE stmt text; BEGIN
         FOR stmt IN SELECT command FROM commands ORDER BY part LOOP
           EXECUTE stmt;
         END LOOP;
       END $$;`
    : `SELECT command FROM commands ORDER BY part \\gexec`;
  function pass(name) {
    return `
\\o /dev/null
${server ? "NOTIFY td_bulk, '" + name + "';\nBEGIN;" : ""}
${commands}
COMMIT;
NOTIFY td_bulk, '${name}_end';
\\o
SELECT count(*), count(DISTINCT sequence),
  bool_and(sequence BETWEEN 1 AND ${rows} AND entry_id = decode(md5(sequence::text), 'hex'))
FROM td_bulk_ids;`;
  }
  return `
CREATE TABLE td_bulk_ids (entry_id BYTEA PRIMARY KEY, sequence INTEGER NOT NULL);
CREATE TEMP TABLE commands AS
  SELECT (n-1)/200 AS part,
    'INSERT INTO td_bulk_ids (entry_id, sequence) VALUES ' ||
    string_agg(format('(%L,%s)', decode(md5(n::text), 'hex'), n), ',' ORDER BY n) ||
    ' ON CONFLICT DO NOTHING RETURNING entry_id' AS command
  FROM generate_series(1, ${rows}) AS n GROUP BY 1;
${server ? "" : `INSERT INTO commands VALUES (-2, 'NOTIFY td_bulk, ''write'''), (-1, 'BEGIN');`}
${pass("write")}
${server ? "" : "UPDATE commands SET command = 'NOTIFY td_bulk, ''retry''' WHERE part = -2;"}
${pass("retry")}
DROP TABLE td_bulk_ids;
`;
}

export async function bulk(sql, run, size = "4000", repeats = "6") {
  const rows = Number(size), rounds = Number(repeats);
  assert.ok(Number.isInteger(rows) && rows >= 1 && rows <= 65536, "Expected 1-65536 IDs");
  assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 30, "Expected 1-30 rounds");
  let marks;
  await sql.listen("td_bulk", name => marks.set(name, performance.now()));
  const paths = ["guest", "forwarded", "server"];
  for (let round = 0; round < rounds; round++) {
    // Rotate the starting path and reverse each second triplet.
    const order = paths.slice();
    if (round % 2) order.reverse();
    for (const path of order) {
      marks = new Map();
      const output = await run(path === "guest", workload(rows, path === "server"));
      const expected = rows + "|" + rows + "|t";
      assert.deepEqual(output.trim().split(/\r?\n/), [expected, expected]);
      for (let i = 0; i < 100 && !marks.has("retry_end"); i++) await sleep(10);
      assert.deepEqual([...marks.keys()], ["write", "write_end", "retry", "retry_end"]);
      const writeMs = marks.get("write_end") - marks.get("write");
      const retryMs = marks.get("retry_end") - marks.get("retry");
      assert.ok(writeMs > 0 && retryMs > 0);
      console.log(JSON.stringify({ round: round + 1, path, rows, writeMs, retryMs }));
    }
    paths.push(paths.shift());
  }
}
