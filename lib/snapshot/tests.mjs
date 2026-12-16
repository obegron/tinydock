import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restore } from "./api.mjs";
import { check } from "./format.mjs";

// Testcontainers for Node caches the first Docker client it discovers. Give
// each suite a separate process and leave the caller's environment alone.
export async function runTests(ref, argv, { cwd, env, ...options } = {}) {
  check(Array.isArray(argv) && argv.length && argv[0] && argv.every(arg => typeof arg === "string"),
    "Expected a host test command and arguments");
  check(options.autoForward !== false, "Testcontainers requires automatic port forwarding");
  const childEnv = { ...process.env, ...env };
  // tc.host takes precedence over DOCKER_HOST in Testcontainers for Node.
  const config = path.join(childEnv.HOME || os.homedir(), ".testcontainers.properties");
  if (fs.existsSync(config) && /^\s*tc\.host\s*[=:]/m.test(fs.readFileSync(config, "utf8"))) {
    throw new Error("Remove tc.host from " + config + " before running against a snapshot");
  }
  const vm = await restore(ref, options);
  try {
    check(vm.dockerHost, "Testcontainers requires a snapshot saved with --docker");
    Object.assign(childEnv, {
      DOCKER_HOST: vm.dockerHost,
      DOCKER_TLS_VERIFY: "",
      TESTCONTAINERS_HOST_OVERRIDE: "127.0.0.1",
      TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE: "/var/run/docker.sock",
    });
    for (const key of ["DOCKER_CONTEXT", "DOCKER_TLS", "DOCKER_CERT_PATH"]) delete childEnv[key];
    return await runSuite(argv, cwd, childEnv, vm.closed);
  } finally { await vm.close(); }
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
