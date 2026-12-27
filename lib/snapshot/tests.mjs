import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { restore, snapshotMem } from "./api.mjs";
import { check } from "./format.mjs";
import { jitOption } from "../dist.mjs";

// tc.host takes precedence over DOCKER_HOST in Testcontainers for Node.
export function checkConfig(env) {
  const config = path.join(env.HOME || os.homedir(), ".testcontainers.properties");
  if (fs.existsSync(config) && /^\s*tc\.host\s*[=:]/m.test(fs.readFileSync(config, "utf8"))) {
    throw new Error("Remove tc.host from " + config + " before running against a snapshot");
  }
}

// Testcontainers for Node caches the first Docker client it discovers. Give
// each suite a separate process and leave the caller's environment alone.
export async function runTests(ref, argv, { files, jobs, ...options } = {}) {
  check(Array.isArray(argv) && argv.length && argv[0] && argv.every(arg => typeof arg === "string"),
    "Expected a host test command and arguments");
  check(options.autoForward !== false, "Testcontainers requires automatic port forwarding");
  checkConfig({ ...process.env, ...options.env });
  if (files) return runFiles(ref, argv, files, jobs, options);
  check(jobs === undefined, "jobs requires files");
  return runOne(ref, argv, options);
}

async function runOne(ref, argv, { cwd, env, onOutput, ...options }) {
  const childEnv = { ...process.env, ...env };
  const vm = await restore(ref, options);
  try {
    check(vm.dockerHost, "Testcontainers requires a snapshot with Docker");
    dockerEnv(childEnv, vm.dockerHost);
    return await runSuite(argv, cwd, childEnv, vm.closed, onOutput);
  } finally { await vm.close(); }
}

// Every VM keeps about one core busy, and its test, the port forwarding and
// this process need some CPU too. A VM can touch all of its guest RAM.
// The JIT needs about 350 MiB more.
export function defaultJobs(mem, { jit = false, cores = os.availableParallelism(), free = process.availableMemory() } = {}) {
  return Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(free * 0.8 / ((mem + (jit ? 900 : 512)) * 2 ** 20))));
}

// VMs from one snapshot publish the same ports, so each needs an address of
// its own. Linux and Windows accept all of 127.0.0.0/8. The middle numbers keep
// two test runs apart.
const address = n => `127.${1 + (process.pid >> 8) % 254}.${process.pid & 255}.${n + 1}`;
function canBind(host) {
  return new Promise(resolve => {
    const server = net.createServer().once("error", () => resolve(false));
    server.listen(0, host, () => server.close(() => resolve(true)));
  });
}

// Runs the command once for each file, each time in a new VM. Its output is
// printed when it ends, so that files do not mix.
async function runFiles(ref, argv, files, jobs, options) {
  const { signal, packDigest, dist, bind, map = [], log = () => {}, stdout = process.stdout, stderr = process.stderr } = options;
  check(Array.isArray(files) && files.length && files.every(file => typeof file === "string" && file), "Expected test files");
  check(jobs === undefined || (Number.isInteger(jobs) && jobs > 0 && jobs < 255), "jobs must be an integer from 1 to 254");
  check(bind === undefined && !map.length, "bind and map cannot be used with files: each VM has its own address");
  const mem = await snapshotMem(ref, { packDigest, signal, dist });
  let count = Math.min(jobs ?? defaultJobs(mem, { jit: jitOption(options.jit) }), files.length, 254);
  const separate = count > 1 && await canBind(address(count));
  if (count > 1 && !separate) {
    log("This computer has only one loopback address, so test files run one after another");
    count = 1;
  }
  log(`Running ${files.length} test files, ${count} at a time`);
  const queue = files.values(), failed = [];
  async function worker(_, n) {
    for (const file of queue) {
      signal?.throwIfAborted();
      const output = [], started = performance.now();
      const command = argv.some(arg => arg.includes("{}")) ? argv.map(arg => arg.replaceAll("{}", () => file)) : [...argv, file];
      let result;
      try {
        const code = await runOne(ref, command, { ...options, log: undefined, keepMemory: files.length > count,
          bind: separate ? address(n + 1) : undefined,
          onOutput: (stream, data) => output.push([stream, data]) });
        signal?.throwIfAborted();
        result = code === 0 ? "passed" : `failed (exit code ${code})`;
      } catch (error) {
        signal?.throwIfAborted();
        result = `failed (${error.message})`;
      }
      if (result !== "passed") failed.push(file);
      for (const [stream, data] of output) (stream === "stdout" ? stdout : stderr).write(data);
      log(`${file} ${result} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    }
  }
  const results = await Promise.allSettled(Array.from({ length: count }, worker));
  const stopped = results.find(result => result.status === "rejected");
  if (stopped) throw stopped.reason;
  log(failed.length ? `${failed.length} of ${files.length} test files failed: ${failed.join(", ")}` : `All ${files.length} test files passed`);
  return failed.length ? 1 : 0;
}

export function dockerEnv(env, dockerHost) {
  Object.assign(env, {
    DOCKER_HOST: dockerHost,
    DOCKER_TLS_VERIFY: "",
    TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE: "/var/run/docker.sock",
    // Testcontainers for Java prefers the strategy it saved in the user's
    // ~/.testcontainers.properties, often the local socket, to DOCKER_HOST.
    TESTCONTAINERS_DOCKER_CLIENT_STRATEGY: "org.testcontainers.dockerclient.EnvironmentAndSystemPropertyClientProviderStrategy",
  });
  // Published ports are at the DOCKER_HOST address, which is the default.
  for (const key of ["DOCKER_CONTEXT", "DOCKER_TLS", "DOCKER_CERT_PATH", "TESTCONTAINERS_HOST_OVERRIDE"]) delete env[key];
  // Only for containers with withReuse(true): a save keeps them running, and
  // a test can find them in the snapshot. The VM is disposable either way.
  env.TESTCONTAINERS_REUSE_ENABLE ??= "true";
  // Ryuk removes containers that a test run leaves behind. The VM goes away
  // with them, and Ryuk takes about 8 s to start in it.
  env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
}

// A save's prepare callback that runs a host command against the VM's Docker.
export function hostCommand(argv, { cwd, env } = {}) {
  check(argv.length && argv.every(arg => typeof arg === "string"), "Expected a command and its arguments");
  return async ({ dockerHost, signal }) => {
    const childEnv = { ...process.env, ...env };
    checkConfig(childEnv);
    dockerEnv(childEnv, dockerHost);
    const stopped = signal.aborted ? Promise.resolve(signal.reason)
      : once(signal, "abort").then(() => signal.reason);
    const code = await runSuite(argv, cwd, childEnv, stopped);
    if (code !== 0) throw new Error(`The host command failed (exit code ${code})`);
  };
}

export async function runSuite([command, ...args], cwd, env, closed, onOutput) {
  // A separate POSIX process group lets cancellation reach test workers too.
  const group = process.platform !== "win32";
  const child = spawn(command, args, { cwd, env, stdio: onOutput ? ["ignore", "pipe", "pipe"] : "inherit", detached: group });
  const exit = once(child, "exit");
  const ended = onOutput && Promise.all(["stdout", "stderr"].map(name =>
    once(child[name].on("data", data => onOutput(name, data)), "close"))).catch(() => {});
  const stop = signal => {
    if (!child.pid) return;
    try {
      if (group) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const result = await Promise.race([exit, closed.then(reason => ({ reason }))]);
  if (!Array.isArray(result)) {
    stop("SIGTERM");
    const timer = setTimeout(() => stop("SIGKILL"), 5000);
    try { await exit; } finally { clearTimeout(timer); }
    throw result.reason;
  }
  // A process that the command leaves behind can hold its output open.
  if (ended) await Promise.race([ended, new Promise(resolve => { setTimeout(resolve, 2000).unref(); })]);
  const [code, signal] = result;
  return code ?? 128 + os.constants.signals[signal];
}
