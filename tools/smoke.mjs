// Exercise a real image without pulling any containers or using host Docker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { emulatorEngine, localBochs } from "../lib/dist.mjs";
import { freePort } from "../lib/relay.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-smoke-"));
const disk = path.join(home, "data.img");
const env = { ...process.env, HOME: home, USERPROFILE: home };
if (emulatorEngine() === "bochs") env.TINYDOCK_BOCHS_DIR = localBochs();
const args = ["bin/tinydock.mjs", "--dist", process.argv[2] || "dist", "--disk", disk, "--disk-size", "1G", "-v"];

async function boot(docker) {
  const port = await freePort();
  const child = spawn(process.execPath, [...args, "--docker-port", String(port), ...(docker ? [] : ["--no-docker"])], {
    env, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  let ready = false;
  try {
    for await (const line of createInterface({ input: child.stderr })) {
      console.error(line);
      if (!line.includes("ready in ")) continue;
      ready = true;
      if (docker) {
        const res = await fetch(`http://127.0.0.1:${port}/_ping`, { signal: AbortSignal.timeout(10000) });
        assert.equal(await res.text(), "OK");
        child.stdin.write("echo persisted >/mnt/data/marker; exit\n");
      } else {
        const other = spawnSync(process.execPath, [...args, "--no-docker"], { env, encoding: "utf8", timeout: 10000 });
        assert.equal(other.status, 1);
        assert.match(other.stderr, /already in use/);
        child.stdin.write("cat /mnt/data/marker; exit\n");
      }
    }
    assert.equal((await exited)[0], 0);
    assert.ok(ready);
    if (!docker) assert.match(output, /persisted/);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

try {
  await boot(true);
  await boot(false);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
