// Only the PostgreSQL fixture lifecycle changes. Each acquisition gets a fresh VM.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { restore } from "../../lib/index.mjs";
import { freePort } from "../../lib/relay.mjs";

export async function start() {
  const port = await freePort();
  const host = "127.0.0.1";
  const vm = await restore(process.env.TD_PG_SNAPSHOT, {
    packDigest: process.env.TD_PG_PACK_DIGEST,
    publish: [port + ":25432"],
    onTiming: process.env.TD_PG_TIMINGS === "1"
      ? event => process.stderr.write("[timing] " + JSON.stringify({ port, ...event }) + "\n")
      : undefined,
    waitForReady: ({ signal }) => promisify(execFile)("pg_isready",
      ["-h", host, "-p", String(port), "-U", "test", "-d", "test", "-t", "5"], { signal }),
  });
  return {
    getId: () => "vm-" + port,
    getHost: () => host,
    getPort: () => port,
    getMappedPort(n) {
      if (n !== 5432) throw new Error("Unexpected PostgreSQL port");
      return port;
    },
    getDatabase: () => "test",
    getUsername: () => "test",
    getPassword: () => "test",
    getConnectionUri: () => "postgres://test:test@" + host + ":" + port + "/test",
    close: () => vm.close(),
  };
}
