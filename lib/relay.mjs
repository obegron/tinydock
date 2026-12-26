// rootlessRelay as a private child process (npm dependency, unmodified).
import { randomUUID } from "node:crypto";
import { readMocks } from "./mock.mjs";
import { didYouMean } from "./cli.mjs";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import { on } from "node:events";
import net from "node:net";

const require = createRequire(import.meta.url);

// Measured in the emulator: jumbo frames stall the emulated NIC, and fixed
// bursts every 5 ms work best. On Bochs, 32-segment bursts move data into
// the guest 58% faster than 16 (tools/api-throughput.mjs). Larger bursts or
// no pacing slow traffic out of the guest. The 1 MiB/s rate cap is lifted.
export const RELAY_PROFILE = {
  RATE_LIMIT_KBPS: "1048576",
  TCP_WINDOW_SIZE: "65535",
  TCP_INITIAL_CWND_BYTES: "65535",
  TCP_SEND_QUEUE_HIGH_WATER_BYTES: "8388608",
  TCP_PACING_MODE: "fixed",
  TCP_SEND_BURST_SEGMENTS: "32",
  TCP_SEND_BURST_INTERVAL_MS: "5",
  VM_MTU: "1500",
  ENABLE_VM_TO_VM: "false",
  LOG_LEVEL: "0",
};

// What VMs sent to the sink, see relay-sink.cjs. An entry comes again when it grows.
export class Sink {
  constructor(ca, some = false) { this.ca = ca; this.some = some; this.entries = new Map(); this.size = 0; }

  add(entry) {
    this.size += entry.data.length - (this.entries.get(entry.id)?.data.length ?? 0);
    if (entry.gone) this.entries.delete(entry.id); else this.entries.set(entry.id, entry);
    for (const [id, { data }] of this.entries) {
      if (this.entries.size <= 20000 && this.size <= 256 * 2 ** 20) break;
      this.entries.delete(id);
      this.size -= data.length;
    }
  }

  // Answers of the user from a file, or none. The relay uses them from now on.
  async mock(relay, file) {
    const rules = file ? readMocks(file, { some: this.some }) : [];
    await this.answer(relay, rules);
    this.compiled = rules;
    this.rules = rules.map(({ key, answers }) => ({ key, answers: answers.map(({ status, delay, fail }) => ({ status, delay, fail })) }));
    this.file = file;
  }

  // Lists of answers begin at their first again, as after a reset of the VM.
  async answer(relay, rules = this.compiled ?? []) {
    const id = randomUUID();
    const set = relay.message(message => message.type === "sink-rules-set" && message.id === id, 10000, undefined, "the sink did not take the answers");
    relay.child.send({ type: "sink-rules", id, rules });
    await set;
  }

  // Those that begin after the entry with this number
  since(id = 0) { return [...this.entries.values()].filter(entry => entry.id > id).sort((a, b) => a.id - b.id); }

  // Programs in the VM then accept its certificates. A disk can have those of an earlier start.
  trust(vm) {
    // In place, because containers can have mounted the file.
    return vm.run(`f=${TRUSTED}; mkdir -p /etc/ssl/certs; touch $f; t=$(mktemp)
sed '/^# tinydock sink/,/^# end/d' $f >$t
{ echo '# tinydock sink'; echo '${this.ca.trim()}'; echo '# end'; } >>$t
cat $t >$f; rm $t`);
  }
}

// The relay's setting for --network, checked here for a clear message.
// mock: whether hosts in a file with answers end here, in place of the real ones.
export function networkRules(text, { mock = false } = {}) {
  if (mock && text !== undefined && text.trim() !== "sink") return { ...networkRules(text), TINYDOCK_SINK: "some" };
  if (text === undefined) return {};
  if (text.trim() === "sink") return { TINYDOCK_SINK: "1" };
  if (/(^|,)\s*sink(:\d+)?\s*(,|$)/.test(text)) throw new Error("sink takes every connection, so it cannot be combined with others");
  for (const rule of text.split(",")) {
    const word = rule.trim().replace(/:\d+$/, "");
    if (/^[a-z][\w-]*$/i.test(word) && !["public", "lan", "none"].includes(word)) {
      throw new Error(`${word} is not public, lan, none or sink${didYouMean(word, ["public", "lan", "none", "sink"]) || "."} Write a computer of your network with its domain, such as nas.local, or its address`);
    }
  }
  const EGRESS = text.trim() === "none" ? "" : text;
  try {
    if (!/(^|,)\s*none\s*(,|$)/.test(EGRESS) && text !== "" && !/(^|,)\s*(,|$)/.test(EGRESS || "x")) {
      const { Egress } = require("rootlessrelay/egress.js");
      new Egress(EGRESS);
      return { EGRESS };
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Error(error.message.replace("EGRESS: ", ""));
  }
  throw new Error("must be none, sink, or a list such as public,lan,pypi.org:443");
}

// Containers in a VM with the sink accept its certificates, too: they see the VM's file,
// and programs that bring their own list are told of it. For HostConfig and Env of a new one.
const TRUSTED = "/etc/ssl/certs/ca-certificates.crt";
export function trustInContainer(config) {
  const host = config.HostConfig ??= {};
  const taken = [...(host.Binds ?? []).map(bind => bind.split(":")[1]), ...(host.Mounts ?? []).map(({ Target }) => Target)];
  if (taken.some(at => at && (TRUSTED === at || TRUSTED.startsWith(at.replace(/\/*$/, "/"))))) return;
  host.Binds = [...host.Binds ?? [], `${TRUSTED}:${TRUSTED}:ro`];
  const set = new Set((config.Env ?? []).map(one => one.split("=")[0]));
  config.Env = [...config.Env ?? [], ...["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "AWS_CA_BUNDLE"].filter(name => !set.has(name)).map(name => `${name}=${TRUSTED}`)];
}

// What a limit means, for the message at the start.
export function describeNetwork(text) {
  const rules = text.split(",").map(rule => rule.trim());
  if (rules.includes("none")) return "nothing";
  if (rules.includes("sink")) return "nothing: tinydock answers every connection itself. See them with tinydock sink";
  const parts = rules.map(rule => rule.replace(/^public\b/, "the internet").replace(/^lan\b/, "your local network"));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  return /^public\b/.test(text) && parts.length === 1 ? `${list}, not your local network` : rules.includes("public") ? list : `only ${list}`;
}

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
    this.sessions = new Map();
    this.renamed = new Map(); // rule id -> its id now, see closeConnections()
    this.closed = new AbortController();
    this.extraEnv = env;
    this.logFile = logFile;
  }

  async start(signal) {
    signal?.throwIfAborted();
    const out = this.logFile ? fs.openSync(this.logFile, "a") : "ignore";
    try {
      this.child = fork(require.resolve("rootlessrelay"), [], {
        env: {
          // The relay's own limit is 45 s, which cuts off a slow query or HTTP
          // request that is still running. RFC 5382 asks for this at least.
          REVERSE_TCP_IDLE_TIMEOUT_MS: String(124 * 60 * 1000),
          ...process.env,
          ...RELAY_PROFILE,
          NODE_USE_ENV_PROXY: undefined, // for our own downloads, see proxy-env.mjs
          ENABLE_WSS: "false",
          WS_BIND_ADDRESS: "127.0.0.1",
          WS_PORT: "0",
          ADMIN_BIND_ADDRESS: "127.0.0.1",
          ADMIN_PORT: "0",
          PROXY_BIND_ADDRESS: "127.0.0.1",
          PROXY_PORT: "0",
          ...this.extraEnv,
        },
        execArgv: ["relay-watchdog.cjs", ...(this.extraEnv.TINYDOCK_SINK ? ["relay-sink.cjs"] : [])].flatMap(name => ["--require", fileURLToPath(new URL(name, import.meta.url))]),
        stdio: ["ignore", out, out, "ipc"],
      });
    } finally {
      // The child owns its copies of stdout and stderr after fork.
      if (typeof out === "number") fs.closeSync(out);
    }
    this.exited = new Promise(resolve => {
      this.child.once("error", err => { this.failure = err; });
      this.child.once("close", code => {
        if (!this.stopping) {
          this.failure ??= new Error(`Relay exited (${code})`);
          if (!signal) console.error("tinydock:", this.failure.message);
        }
        this.closed.abort(this.failure ?? new Error("Relay stopped"));
        resolve();
      });
    });
    // Start tracking before the first VM can connect, including IPs learned
    // before waitForIP runs. A release only invalidates its own session.
    this.child.on("message", ({ type, sessionId, vmIP, entry, ca }) => {
      if (type === "sink") this.sink.add(entry);
      if (type === "sink-ready") this.sink = new Sink(ca, this.extraEnv.TINYDOCK_SINK === "some");
      if (type === "vm-ip") this.sessions.set(sessionId, vmIP);
      if (type === "vm-ip-released") this.sessions.delete(sessionId);
    });
    try {
      const { wsPort, adminPort, proxyPort } = await this.message(
        msg => msg.type === "ready", 10000, signal, "Relay did not announce readiness");
      Object.assign(this, { wsPort, adminPort, proxyPort });
      return this;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async message(matches, ms, signal, timeoutMessage) {
    const timeout = AbortSignal.timeout(ms);
    const limit = AbortSignal.any([this.closed.signal, timeout, ...(signal ? [signal] : [])]);
    try {
      for await (const [msg] of on(this.child, "message", { signal: limit })) {
        if (matches(msg)) return msg;
      }
    } catch (error) {
      if (timeout.aborted && limit.reason === timeout.reason) throw new Error(timeoutMessage);
      throw limit.reason ?? error;
    }
  }

  async waitForIP(ip, signal) {
    signal?.throwIfAborted();
    this.closed.signal.throwIfAborted();
    if ([...this.sessions.values()].includes(ip)) return;
    await this.message(msg => msg.type === "vm-ip" && msg.vmIP === ip, 5000, signal,
      "Relay did not learn guest IP");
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

  async forwardLocal(vm, port, bind = "127.0.0.1") {
    return this.api("POST", "/api/rules", {
      type: "port", vm, port, protocols: ["tcp"], host_port: 0, bind_address: bind,
    });
  }

  async unforward(id) {
    await this.api("DELETE", `/api/rules/${this.renamed.get(id) ?? id}`).catch(() => {});
    this.renamed.delete(id);
  }

  // Closes all connections from this computer to VMs. The function that it
  // returns opens the same ports again. Callers can go on using the old ids.
  async closeConnections() {
    const rules = await this.api("GET", "/api/rules");
    await Promise.all(rules.map(({ id }) => this.api("DELETE", `/api/rules/${id}?connections=close`)));
    return async () => {
      if (!rules.length) return;
      const created = [];
      // The relay takes at most 256 at a time.
      for (let i = 0; i < rules.length; i += 256) created.push(...await this.api("POST", "/api/rules", rules.slice(i, i + 256).map(({ id, ...rule }) => rule)));
      const first = new Map([...this.renamed].map(([id, now]) => [now, id]));
      rules.forEach(({ id }, i) => this.renamed.set(first.get(id) ?? id, created[i].id));
    };
  }

  // For register(), see tinydock sink
  get sinkAction() {
    return this.sink && {
      sink: ({ since }) => ({ entries: this.sink.since(Number(since ?? 0)) }),
      mock: async ({ file, clear }) => {
        if (file || clear) await this.sink.mock(this, file);
        return { file: this.sink.file, rules: this.sink.rules ?? [] };
      },
    };
  }

  // Before a VM connects again, so that waitForIP waits for the new connection.
  forgetIP(ip) {
    for (const [session, its] of this.sessions) if (its === ip) this.sessions.delete(session);
  }

  stop() {
    if (!this.stopping) {
      this.stopping = true;
      this.child?.kill();
    }
    return this.exited;
  }
}
