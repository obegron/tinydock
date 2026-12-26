// Time docker exec and docker run --rm through the host Docker API, with the
// default seccomp profile and with seccomp=unconfined, optionally with an
// alternative OCI runtime registered in the guest image.
//
//   node tools/exec-bench.mjs [dist] [--runtime=NAME] [--runs=N]
//
// Docker data stays in RAM. Uses Docker Hub for alpine:3.23.
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { freePort } from "../lib/relay.mjs";

const run = promisify(execFile);
const dist = process.argv.slice(2).find(a => !a.startsWith("--")) || "dist";
const runtime = process.argv.find(a => a.startsWith("--runtime="))?.split("=")[1];
const runs = Number(process.argv.find(a => a.startsWith("--runs="))?.split("=")[1] || 8);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-exec-"));
const port = await freePort();
const child = spawn(process.execPath, ["bin/tinydock.mjs", "--shell", "--dist", dist, "--port", String(port)],
  { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
child.stdout.resume();
const exited = once(child, "exit");
const docker = (...args) => run("docker", args, { env: { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${port}` } });
const median = v => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
async function time(label, args) {
  await docker(...args); // warm up
  const t = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await docker(...args);
    t.push(performance.now() - start);
  }
  console.log(`${label.padEnd(34)} median ${median(t).toFixed(0)} ms  [${Math.min(...t).toFixed(0)}-${Math.max(...t).toFixed(0)}]`);
}

try {
  for await (const line of createInterface({ input: child.stderr })) if (line.includes("ready in ")) break;
  const rt = runtime ? ["--runtime", runtime] : [];
  await docker("pull", "-q", "alpine:3.23");
  await docker("run", "-d", "--name", "def", ...rt, "alpine:3.23", "sleep", "1d");
  await docker("run", "-d", "--name", "unc", ...rt, "--security-opt", "seccomp=unconfined", "alpine:3.23", "sleep", "1d");
  const daemonDefault = (await docker("info", "-f", "{{.DefaultRuntime}}")).stdout.trim();
  console.log(`runtime: ${runtime ?? daemonDefault + " (daemon default)"}, ${runs} runs each`);
  await time("docker exec, default seccomp", ["exec", "def", "true"]);
  await time("docker exec, seccomp=unconfined", ["exec", "unc", "true"]);
  await time("docker run --rm, default seccomp", ["run", "--rm", ...rt, "alpine:3.23", "true"]);
  await time("docker run --rm, seccomp=unconfined", ["run", "--rm", ...rt, "--security-opt", "seccomp=unconfined", "alpine:3.23", "true"]);
  await time("docker version (API round trip)", ["version", "-f", "{{.Server.Version}}"]);
} finally {
  child.stdin.write("exit\n");
  await Promise.race([exited, new Promise(r => setTimeout(r, 60000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
