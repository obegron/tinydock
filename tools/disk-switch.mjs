// Docker state on one data disk across driver switches: NBD -> virtio -> NBD.
//
//   node tools/disk-switch.mjs [dist]
//
// Pulls an image and fills a volume with random data on NBD, checks both
// and adds a container on virtio-blk, then runs that container again on
// NBD. Each boot must unmount the disk cleanly. Uses Docker Hub.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { freePort } from "../lib/relay.mjs";

const run = promisify(execFile);
const dist = process.argv[2] || "dist";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-disk-switch-"));
const disk = path.join(home, "data.img");
const env = { ...process.env, HOME: home, USERPROFILE: home };

async function boot(driver, steps) {
  const port = await freePort();
  const child = spawn(process.execPath, ["bin/tinydock.mjs", "--shell", "--dist", dist, "--disk", disk,
    "--disk-driver", driver, "--port", String(port), "-v"], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.resume();
  const exited = once(child, "exit");
  const docker = (...args) => run("docker", args, { env: { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${port}` } })
    .then(r => r.stdout.trim());
  let unmounted = false, ok = false;
  try {
    for await (const line of createInterface({ input: child.stderr })) {
      if (process.env.VERBOSE) console.error("  | " + line);
      if (line.includes("data disk unmounted")) unmounted = true;
      if (!line.includes("ready in ")) continue;
      await steps(docker);
      ok = true;
      child.stdin.write("exit\n");
    }
    assert.equal((await exited)[0], 0, "launcher exit code");
    assert.ok(ok && unmounted, "disk did not unmount cleanly");
    console.log(`PASS ${driver}`);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

try {
  await boot("nbd", async docker => {
    await docker("pull", "-q", "alpine:3.23");
    await docker("volume", "create", "keep");
    await docker("run", "--rm", "-v", "keep:/d", "alpine:3.23", "sh", "-c",
      "head -c 8388608 /dev/urandom >/d/blob && sha256sum /d/blob >/d/sum && sync");
  });
  await boot("virtio", async docker => {
    assert.match(await docker("images", "-q", "alpine:3.23"), /^[0-9a-f]+$/, "image lost after switch");
    assert.match(await docker("run", "--rm", "-v", "keep:/d", "alpine:3.23", "sha256sum", "-c", "/d/sum"), /OK$/);
    await docker("pull", "-q", "nginx:alpine");
    await docker("create", "--name", "web", "-v", "keep:/d:ro", "nginx:alpine");
    await docker("start", "web");
    assert.match(await docker("exec", "web", "sha256sum", "-c", "/d/sum"), /OK$/);
    await docker("stop", "-t", "1", "web");
  });
  await boot("nbd", async docker => {
    await docker("start", "web");
    assert.match(await docker("exec", "web", "sha256sum", "-c", "/d/sum"), /OK$/);
    assert.match(await docker("exec", "web", "wget", "-qO-", "http://127.0.0.1/"), /nginx/i);
    await docker("stop", "-t", "1", "web");
  });
  console.log("all checks passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
