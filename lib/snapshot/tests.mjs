import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restore } from "./api.mjs";
import { check } from "./format.mjs";

// tc.host takes precedence over DOCKER_HOST in Testcontainers for Node.
function checkConfig(env) {
  const config = path.join(env.HOME || os.homedir(), ".testcontainers.properties");
  if (fs.existsSync(config) && /^\s*tc\.host\s*[=:]/m.test(fs.readFileSync(config, "utf8"))) {
    throw new Error("Remove tc.host from " + config + " before running against a snapshot");
  }
}

// Testcontainers for Node caches the first Docker client it discovers. Give
// each suite a separate process and leave the caller's environment alone.
export async function runTests(ref, argv, { cwd, env, ...options } = {}) {
  check(Array.isArray(argv) && argv.length && argv[0] && argv.every(arg => typeof arg === "string"),
    "Expected a host test command and arguments");
  check(options.autoForward !== false, "Testcontainers requires automatic port forwarding");
  const childEnv = { ...process.env, ...env };
  checkConfig(childEnv);
  const vm = await restore(ref, options);
  try {
    check(vm.dockerHost, "Testcontainers requires a snapshot saved with --docker");
    dockerEnv(childEnv, vm.dockerHost);
    return await runSuite(argv, cwd, childEnv, vm.closed);
  } finally { await vm.close(); }
}

function dockerEnv(env, dockerHost) {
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

export async function runSuite([command, ...args], cwd, env, closed) {
  // A separate POSIX process group lets cancellation reach test workers too.
  const group = process.platform !== "win32";
  const child = spawn(command, args, { cwd, env, stdio: "inherit", detached: group });
  const exit = once(child, "exit");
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
  const [code, signal] = result;
  return code ?? 128 + os.constants.signals[signal];
}
