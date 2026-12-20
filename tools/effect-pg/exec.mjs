// Run against a local snapshot built by prepare.mjs. Durations are host ms.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { restore } from "../../lib/index.mjs";
import { freePort } from "../../lib/relay.mjs";

const [snapshot, count = "3", mode = "default"] = process.argv.slice(2);
if (!snapshot || !/^[1-9]\d?$/.test(count) || !["default", "tmpfs"].includes(mode)) {
  throw new Error("Usage: node exec.mjs SNAPSHOT [1-99] [default|tmpfs]");
}
const execute = promisify(execFile);

for (let round = 1; round <= Number(count); round++) {
  const port = await freePort();
  const result = { round, mode };
  async function time(name, task) {
    const start = performance.now();
    const value = await task();
    result[name] = Math.round(performance.now() - start);
    return value;
  }
  const signal = AbortSignal.timeout(90000);
  const vm = await time("restore", () => restore(snapshot, { publish: [port + ":25432"], signal }));
  try {
    async function request(path, body) {
      const response = await fetch(vm.dockerHost.replace(/^tcp:/, "http:") + path, {
        signal, redirect: "error", method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await response.text();
      assert.ok(response.ok, path + " " + response.status + " " + data);
      return data;
    }
    await time("hostReady", () => execute("pg_isready", ["-h", "127.0.0.1", "-p", String(port),
      "-U", "test", "-d", "test"], { signal, env: { PATH: process.env.PATH, PGSSLMODE: "disable" } }));
    await time("shell", () => vm.exec("true"));
    // Temporary mounts disappear when this disposable VM closes.
    if (mode === "tmpfs") {
      const bytes = await time("copy", () => vm.exec(`set -eu
        dir=$(mktemp -d /run/td-exec-XXXXXX)
        for file in docker runc; do
          cp /usr/bin/$file "$dir/$file"
          mount --bind "$dir/$file" /usr/bin/$file
        done
        du -sk "$dir" | cut -f1`));
      result.tmpfsKiB = Number(bytes.trim());
    }
    await time("cliVersion", () => vm.exec("docker --version"));
    await time("cliInspect", () => vm.exec("docker inspect -f '{{.State.Running}}' pg"));
    await time("apiInspect", () => request("/containers/pg/json"));
    async function apiExec() {
      const { Id } = JSON.parse(await time("create", () => request("/containers/pg/exec",
        { AttachStdout: true, AttachStderr: true, Cmd: ["true"] })));
      assert.ok(Id);
      await time("start", () => request("/exec/" + Id + "/start", { Detach: false, Tty: false }));
      const state = JSON.parse(await time("inspect", () => request("/exec/" + Id + "/json")));
      assert.equal(state.Running, false);
      assert.equal(state.ExitCode, 0);
    }
    const cliExec = () => time("cliExec", () => vm.exec("docker exec pg true"));
    for (const run of round % 2 ? [cliExec, apiExec] : [apiExec, cliExec]) await run();
    await time("cliReady", () => vm.exec("docker exec pg pg_isready -q -h 127.0.0.1 -U test -d test"));
    console.log(JSON.stringify(result));
  } finally { await vm.close(); }
}
