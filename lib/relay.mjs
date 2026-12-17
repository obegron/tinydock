// rootlessRelay as a private child process (npm dependency, unmodified).
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import net from "node:net";

const require = createRequire(import.meta.url);

// Measured in the emulator: the guest's packet-receive path is CPU bound at
// ~1.2 MiB/s, jumbo frames stall the emulated NIC, and fixed 16-segment
// bursts every 5 ms were the best pacing. The default 1 MiB/s rate cap is lifted.
export const RELAY_PROFILE = {
  RATE_LIMIT_KBPS: "1048576",
  TCP_WINDOW_SIZE: "65535",
  TCP_INITIAL_CWND_BYTES: "65535",
  TCP_SEND_QUEUE_HIGH_WATER_BYTES: "8388608",
  TCP_PACING_MODE: "fixed",
  TCP_SEND_BURST_SEGMENTS: "16",
  TCP_SEND_BURST_INTERVAL_MS: "5",
  VM_MTU: "1500",
  ENABLE_VM_TO_VM: "false",
  LOG_LEVEL: "0",
};

export function freePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, host, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export class Relay {
  constructor({ env = {}, logFile } = {}) {
    this.extraEnv = env;
    this.logFile = logFile;
  }

  async start(signal) {
    this.wsPort = await freePort();
    this.adminPort = await freePort();
    this.proxyPort = await freePort();
    signal?.throwIfAborted();
    const out = this.logFile ? fs.openSync(this.logFile, "a") : "ignore";
    this.child = fork(require.resolve("rootlessrelay"), [], {
      env: {
        ...process.env,
        ...RELAY_PROFILE,
        ENABLE_WSS: "false",
        WS_BIND_ADDRESS: "127.0.0.1",
        WS_PORT: String(this.wsPort),
        ADMIN_BIND_ADDRESS: "127.0.0.1",
        ADMIN_PORT: String(this.adminPort),
        PROXY_BIND_ADDRESS: "127.0.0.1",
        PROXY_PORT: String(this.proxyPort),
        ...this.extraEnv,
      },
      execArgv: ["--require", fileURLToPath(new URL("./relay-watchdog.cjs", import.meta.url))],
      stdio: ["ignore", out, out, "ipc"],
    });
    this.exited = new Promise(resolve => {
      this.child.once("error", err => { this.failure = err; });
      this.child.once("close", code => {
        if (!this.stopping) {
          this.failure ??= new Error(`Relay exited (${code})`);
          if (!signal) console.error("tinydock:", this.failure.message);
        }
        resolve();
      });
    });
    // Probe quickly during typical startup, then back off for slower hosts.
    const deadline = performance.now() + 10000;
    for (let delay = 10; performance.now() < deadline; delay = Math.min(delay * 2, 100)) {
      signal?.throwIfAborted();
      if (this.failure) throw this.failure;
      try {
        await this.api("GET", "/api/sessions");
        return this;
      } catch {
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw new Error("relay did not start");
  }

  get wsUrl() {
    return `ws://127.0.0.1:${this.wsPort}/`;
  }

  async api(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${this.adminPort}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`relay ${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }

  // Forward 127.0.0.1:hostPort (bindAddress) -> vm:port. Returns the rule id.
  async forward(vm, port, hostPort, bindAddress = "127.0.0.1") {
    const rule = await this.api("POST", "/api/rules", {
      type: "port", vm, port, protocols: ["tcp"], host_port: hostPort, bind_address: bindAddress,
    });
    return rule.id;
  }

  async unforward(id) {
    await this.api("DELETE", `/api/rules/${id}`).catch(() => {});
  }

  stop() {
    if (!this.stopping) {
      this.stopping = true;
      this.child?.kill();
    }
    return this.exited;
  }
}
