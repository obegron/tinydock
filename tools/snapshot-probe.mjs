// The save process exits before each independent restore starts.
import { once } from "node:events";
import { createInterface } from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const docker = process.argv.includes("--docker");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-snapshot-"));
const snapshot = path.join(root, "image");
const marker = randomUUID();
const cli = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));

function execute(action, script) {
  const args = [cli, action, snapshot, "--exec", "set -e\n" + script];
  if (!docker && action === "save") args.push("--no-docker");
  const output = path.join(root, "output");
  const fd = fs.openSync(output, "w");
  try {
    execFileSync(process.execPath, args, { stdio: ["ignore", fd, "inherit"], timeout: 180000 });
  } finally {
    fs.closeSync(fd);
  }
  const result = fs.readFileSync(output, "utf8");
  console.log(action, result.trim());
  return result.trim();
}

// An independent host client should see the original running container.
async function checkServer(expected) {
  const child = spawn(process.execPath, [cli, "restore", snapshot], {
    stdio: ["ignore", "pipe", "inherit"], timeout: 60000,
  });
  const exit = once(child, "exit");
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(30000) });
    const match = /^export DOCKER_HOST=tcp:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
    assert.ok(match, line);
    const res = await fetch(`http://127.0.0.1:${match[1]}/containers/sleeper/json`, {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 200);
    const { State } = await res.json();
    assert.equal(`${State.Running} ${State.Pid} ${State.StartedAt}`, expected.split("\n").at(-1));
    console.log("Host API confirmed the restored container");
  } finally {
    child.kill("SIGTERM");
    await exit;
  }
  assert.equal((await exit)[0], 0);
}

const setup = docker ? `
  cd /
  tar -cf - bin/busybox lib/ld-musl-x86_64.so.1 | docker import - snapshot-test >/dev/null
  docker run -d --name sleeper snapshot-test /bin/busybox sleep 3600 >/dev/null` : "";
const read = `
  cat /tmp/marker /proc/sys/kernel/random/boot_id
  ${docker ? "docker inspect -f '{{.State.Running}} {{.State.Pid}} {{.State.StartedAt}}' sleeper" : ""}`;
try {
  const expected = execute("save", `
    ${setup}
    echo ${marker} >/tmp/marker
    sh -c 'value=${marker}; kill -STOP $$; echo "$value" >/tmp/resumed' </dev/null >/dev/null 2>&1 &
    echo $! >/tmp/pid
    ${read}`);
  assert.ok(expected.startsWith(marker));
  if (docker) assert.match(expected, /^true [1-9]/m);
  for (let i = 0; i < 2; i++) {
    const actual = execute("restore", `
      test ! -e /tmp/resumed
      kill -CONT $(cat /tmp/pid)
      ${read}
      for i in 1 2 3 4 5; do test -f /tmp/resumed && break; sleep 1; done
      test "$(cat /tmp/resumed)" = "${marker}"
      rm /tmp/marker`);
    assert.equal(actual, expected);
  }
  if (docker) await checkServer(expected);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
