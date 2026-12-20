// Exercise a real image without pulling any containers or using host Docker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { localBochs } from "../lib/dist.mjs";
import { freePort } from "../lib/relay.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-smoke-"));
const share = path.join(home, "share");
const payload = randomBytes(256 * 1024 + 17);
const disk = path.join(home, "data.img");
const env = { ...process.env, HOME: home, USERPROFILE: home };
env.TINYDOCK_BOCHS_DIR = localBochs();
const args = ["bin/tinydock.mjs", "--dist", process.argv[2] || "dist",
  "--share", share, "--disk", disk, "--disk-size", "1G", "-v"];

async function boot(docker) {
  const port = await freePort();
  const child = spawn(process.execPath, [...args, "--docker-port", String(port), ...(docker ? [] : ["--no-docker"])], {
    env, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  let output = "";
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-4096); });
  let ready = false;
  try {
    for await (const line of createInterface({ input: child.stderr })) {
      console.error(line);
      if (!line.includes("ready in ")) continue;
      ready = true;
      if (docker) {
        const res = await fetch(`http://127.0.0.1:${port}/_ping`, { signal: AbortSignal.timeout(10000) });
        assert.equal(await res.text(), "OK");
        const version = await fetch(`http://127.0.0.1:${port}/version`, { signal: AbortSignal.timeout(10000) });
        assert.equal(line.match(/Docker ([^,]+),/)?.[1], (await version.json()).Version);
        // Exercise both out-of-band response replacement and normal writes
        // over a previously executed file on the 9p root.
        child.stdin.write([
          "tdio get clock .td/check", "a=$(cat /.td/check)", "sleep 0.1",
          "tdio get clock .td/check", "b=$(cat /.td/check)", 'test "$a" -lt "$b"',
          "cp /bin/busybox /.td/true", "/.td/true",
          "echo '#!/bin/sh' >/.td/true", "echo 'echo updated' >>/.td/true",
          'test "$( /.td/true )" = updated',
          "cp /mnt/host/input /mnt/data/marker",
        ].join(" && ") + "; exit\n");
      } else {
        const other = spawnSync(process.execPath, [...args, "--no-docker"], { env, encoding: "utf8", timeout: 10000 });
        assert.equal(other.status, 1);
        assert.match(other.stderr, /already in use/);
        child.stdin.write("cp /mnt/data/marker /mnt/host/output; exit\n");
      }
    }
    assert.equal((await exited)[0], 0);
    assert.ok(ready);
    if (!docker) {
      const file = path.join(share, "output");
      assert.ok(fs.existsSync(file) && fs.readFileSync(file).equals(payload), "Disk or share data changed");
    }
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

try {
  fs.mkdirSync(share);
  fs.writeFileSync(path.join(share, "input"), payload);
  await boot(true);
  await boot(false);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
