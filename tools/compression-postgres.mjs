// docker save -o pg.tar postgres:14-alpine
// bash tools/effect-pg/seed.sh seed.tar
// node tools/compression-postgres.mjs DIST pg.tar seed.tar [--capture DIR]
import assert from "node:assert/strict";
import path from "node:path";
import { compatibility } from "../lib/snapshot/format.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";
import { VM } from "../lib/vm.mjs";
import { Relay } from "../lib/relay.mjs";

const [dist, image, seed, option, destination] = process.argv.slice(2);
if (!seed || (option !== undefined && (option !== "--capture" || !destination)))
  throw new Error("Expected DIST IMAGE.tar SEED.tar [--capture DIR]");
const relay = new Relay();
const signal = AbortSignal.timeout(600000);
let vm;
async function run(command) {
  const { rc, output } = await vm.run("set -eu -o pipefail\n" + command);
  assert.equal(rc, 0, output);
  return output.trim();
}
async function load(file, command) {
  const id = vm.shareFile(path.resolve(file));
  try { await run(`tdio cat file/${id} | ${command}`); }
  finally { vm.unshareFile(id); }
}
async function time(label, command) {
  const start = performance.now();
  const output = await run(command);
  console.log(label, Math.round(performance.now() - start), "ms", output);
}

try {
  await relay.start(signal);
  const distDir = path.resolve(dist);
  const netUrl = relay.wsUrl;
  vm = destination
    ? new SnapshotVM({ distDir, netUrl, manifest: { ...compatibility(distDir), docker: true } })
    : new VM({ distDir, netUrl, mem: 1536, cmdline: "TD_AGENT=1 TD_PORTRANGE=20000-29999" });
  signal.addEventListener("abort", () => vm.terminate(), { once: true });
  console.log(await vm.start().ready);
  await load(image, "docker load -q");
  console.log("loaded PostgreSQL");
  await run(destination ? "mkdir /tmp/pgdata /tmp/io" : "mkdir /tmp/pgdata");
  await load(seed, "tar xf - -C /tmp/pgdata");
  const sql = "docker exec -i pg psql -X -v ON_ERROR_STOP=1 -Atq -U test";
  await run(`docker run -d --name pg --network none ${destination ? "-v /tmp/io:/io " : ""}-v /tmp/pgdata:/var/lib/postgresql/data postgres:14-alpine
    for i in $(seq 30); do docker exec pg pg_isready -U test && break; sleep 1; done
    ${sql} -c "create table sample as select i, repeat('tinydock backup ', 6) || md5(i::text) as payload from generate_series(1,25000) i"
    docker exec pg pg_dump -U test -t sample test >/tmp/data.sql`);
  console.log("dump bytes", await run("wc -c </tmp/data.sql"));
  if (destination) {
    await run("cp /tmp/data.sql /tmp/io/data.sql");
    console.log("Captured", (await vm.capture(path.resolve(destination), signal)).id);
  } else {
    await benchmark(sql);
  }
} finally {
  await vm?.terminate();
  await relay.stop();
}

async function benchmark(sql) {
  const check = `${sql} -c "select count(*), md5(string_agg(payload, ',' order by i)) from sample"`;
  const expected = await run(check);
  assert.match(expected, /^25000\|/);
  const filters = { guest: ["gzip -6c", "gunzip -c"], host: ["tdio gzip", "tdio gunzip"] };
  for (let i = 1; i <= 3; i++) {
    for (const name of i === 2 ? ["host", "guest"] : ["guest", "host"]) {
      const [compress, decompress] = filters[name];
      await time(name + " gzip", `${compress} </tmp/data.sql >/tmp/${name}.gz`);
      await time(name + " gunzip", `${decompress} </tmp/guest.gz >/tmp/check`);
      await run("cmp /tmp/check /tmp/data.sql");
    }
  }
  console.log(await run("wc -c /tmp/*.gz"));
  const paths = { ...filters, plain: ["cat", "cat"] };
  for (const order of [["guest", "host", "plain"], ["host", "plain", "guest"], ["plain", "guest", "host"]]) {
    for (const name of order) {
      const [compress, decompress] = paths[name];
      await time(name + " backup", `docker exec pg pg_dump -U test -t sample test | ${compress} >/tmp/backup`);
      await run(`${sql} -c "drop table sample"`);
      await time(name + " restore", `${decompress} </tmp/backup | ${sql}`);
      assert.equal(await run(check), expected);
      console.log("verified", expected);
    }
  }
}
