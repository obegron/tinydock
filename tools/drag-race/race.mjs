// An ordinary Testcontainers test, the same for real Docker and for tinydock.
// It says how long each part took.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, getContainerRuntimeClient } from "testcontainers";
import pg from "pg";

const patience = 300_000; // a machine with one slow CPU needs more than the usual two minutes
const begin = performance.now();
let last = begin;
const lap = what => { const now = performance.now(); console.log(`LAP ${what}: ${((now - last) / 1000).toFixed(1)} s`); last = now; };
after(() => { last = begin; lap("the tests in all"); });

test("Docker answers", async () => {
  const { info } = await getContainerRuntimeClient();
  console.log(`LAP Docker ${info.containerRuntime.serverVersion} on ${info.containerRuntime.operatingSystem}, ${info.containerRuntime.cpus} CPU`);
  lap("find Docker");
});

test("Redis keeps a value", async () => {
  const redis = await new GenericContainer("redis:8-alpine").withExposedPorts(6379).withStartupTimeout(patience).start();
  lap("Redis: pull and start");
  assert.match((await redis.exec(["redis-cli", "set", "lane", "1"])).output, /OK/);
  assert.match((await redis.exec(["redis-cli", "get", "lane"])).output, /1/);
  await redis.stop();
  lap("Redis: use and stop");
});

test("PostgreSQL adds up 10,000 rows", async () => {
  const database = await new PostgreSqlContainer("postgres:17-alpine").withStartupTimeout(patience).start();
  lap("PostgreSQL: pull and start");
  const client = new pg.Client({ connectionString: database.getConnectionUri() });
  await client.connect();
  await client.query("create table t (id serial primary key, n int not null)");
  await client.query("insert into t (n) select generate_series(1, 10000)");
  for (let i = 0; i < 100; i++) await client.query("update t set n = n + 1 where id = $1", [i + 1]);
  const { rows: [{ sum }] } = await client.query("select sum(n)::int as sum from t");
  assert.equal(sum, 50005100);
  await client.end();
  await database.stop();
  lap("PostgreSQL: use and stop");
});
