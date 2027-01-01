// rootlessRelay as a private child process (npm dependency, unmodified).
import { requestGate } from "./gate.mjs";
import { retry } from "./fast-pull.mjs";
import { randomUUID } from "node:crypto";
import { checkSome, hostPattern, readMocks } from "./mock.mjs";
import { didYouMean } from "./cli.mjs";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import { on } from "node:events";
import http from "node:http";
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
  IPV6_PEERS: undefined, // Only an explicit cluster option can enable peer IPv6.
  LOG_LEVEL: "0",
};

// What VMs sent to the sink, see relay-sink.cjs. An entry comes again when it grows.
export class Sink {
  constructor(ca) { this.ca = ca; this.entries = new Map(); this.size = 0; }

  add(entry) {
    this.size += entry.data.length - (this.entries.get(entry.id)?.data.length ?? 0);
    if (entry.gone) this.entries.delete(entry.id); else this.entries.set(entry.id, entry);
    for (const [id, { data }] of this.entries) {
      if (this.entries.size <= 20000 && this.size <= 256 * 2 ** 20) break;
      this.entries.delete(id);
      this.size -= data.length;
    }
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
  const parts = text.split(",").map(rule => rule.trim());
  if (parts.includes("silent")) {
    if (parts.some(part => /^sink(:|$)/.test(part))) throw new Error("sink answers every connection, so it cannot be combined with silent");
    return { ...networkRules(parts.filter(part => part !== "silent").join(",") || "none"), TINYDOCK_SILENT: "1" };
  }
  if (text.trim() === "sink") return { TINYDOCK_SINK: "1" };
  if (/(^|,)\s*sink(:\d+)?\s*(,|$)/.test(text)) throw new Error("sink takes every connection, so it cannot be combined with others");
  for (const rule of text.split(",")) {
    const word = rule.trim().replace(/:\d+$/, "");
    if (/^[a-z][\w-]*$/i.test(word) && !["public", "lan", "none"].includes(word)) {
      throw new Error(`${word} is not public, lan, none, silent or sink${didYouMean(word, ["public", "lan", "none", "silent", "sink"]) || "."} Write a computer of your network with its domain, such as nas.local, or its address`);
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
const DOCKER_PORT = 2375; // in the VM
const MAX_RECORDED = 64 * 2 ** 20;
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
  if (rules.includes("silent")) {
    const others = describeNetwork(rules.filter(rule => rule !== "silent").join(",") || "none");
    return others === "nothing" ? "nothing, and nobody answers" : `${others}. Others never answer`;
  }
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
  constructor({ env = {}, network, logFile } = {}) {
    this.network = network;
    this.sessions = new Map();
    this.requests = requestGate(); // to Docker's API
    this.renamed = new Map(); // rule id -> its id now, see closeConnections()
    this.guarded = new Map(); // rule id -> its port, which leads to Docker's API. See relay-guard.cjs
    this.own = new Set(); // rules for tinydock itself, which it cannot do without
    this.lost = new Set(); // rules whose port another program took meanwhile, see AutoForward
    this.closed = new AbortController();
    this.extraEnv = env;
    this.logFile = logFile;
  }

  async start(signal) {
    signal?.throwIfAborted();
    const out = this.logFile ? openLog(this.logFile) : "ignore";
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
        execArgv: ["relay-watchdog.cjs", "relay-guard.cjs", "relay-sink.cjs"].flatMap(name => ["--require", fileURLToPath(new URL(name, import.meta.url))]),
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
    this.child.on("message", message => this.hear(message));
    try {
      const { wsPort, adminPort, proxyPort } = await this.message(
        msg => msg.type === "ready", 10000, signal, "Relay did not announce readiness");
      Object.assign(this, { wsPort, adminPort, proxyPort });
      // They change what reaches the VMs, such as a new way to Docker's API.
      for (const port of [adminPort, proxyPort]) if (port) this.guard(port, true);
      return this;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  hear({ type, sessionId, vmIP, entry, ca, answer }) {
    if (type === "recorded" && this.recording) {
      this.recording.size += answer.body?.length ?? 0;
      if (this.recording.size > MAX_RECORDED) { delete answer.body; answer.problem ??= "came after 64 MB of others"; }
      this.recording.answers.push(answer);
    }
    if (type === "sink") this.sink.add(entry);
    if (type === "sink-ready") this.sink = new Sink(ca);
    if (type === "vm-ip") this.sessions.set(sessionId, vmIP);
    if (type === "vm-ip-released") this.sessions.delete(sessionId);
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

  // Not with fetch(), which needs WebAssembly memory of its own. A 32-bit computer can
  // have no room for that beside the VM.
  async api(method, path, body) {
    const { status, text } = await new Promise((resolve, reject) => {
      const data = body && Buffer.from(JSON.stringify(body));
      const req = http.request({ host: "127.0.0.1", port: this.adminPort, path, method, agent: false,
        headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {} }, res => {
        const parts = [];
        res.on("data", part => parts.push(part)).on("error", reject).on("end", () => resolve({ status: res.statusCode, text: String(Buffer.concat(parts)) }));
      });
      req.on("error", reject).end(data);
    }).catch(error => { throw new Error(`the relay does not answer: ${error.message || error.code}`, { cause: error }); });
    if (status < 200 || status > 299) throw new Error(`relay ${method} ${path}: ${status} ${text}`);
    return status === 204 ? null : JSON.parse(text);
  }

  async forwardLocal(vm, port, bind = "127.0.0.1") {
    const rule = await this.api("POST", "/api/rules", {
      type: "port", vm, port, protocols: ["tcp"], host_port: 0, bind_address: bind,
    });
    this.own.add(rule.id);
    if (port === DOCKER_PORT) { this.guarded.set(rule.id, rule.host_port); this.guard(rule.host_port, true); }
    return rule;
  }
  guard(port, on) { if (this.child?.connected) this.child.send({ type: "guard", port, on }); }

  async unforward(id) {
    await this.api("DELETE", `/api/rules/${this.renamed.get(id) ?? id}`).catch(() => {});
    this.renamed.delete(id);
    this.own.delete(id);
    if (this.guarded.has(id)) this.guard(this.guarded.get(id), false);
    this.guarded.delete(id);
  }

  // Closes all connections from this computer to VMs. The function that it
  // returns opens the same ports again. Callers can go on using the old ids.
  async closeConnections() {
    const rules = await this.api("GET", "/api/rules");
    await Promise.all(rules.map(({ id }) => this.api("DELETE", `/api/rules/${id}?connections=close`)));
    return async () => {
      if (!rules.length) return;
      const first = new Map([...this.renamed].map(([id, now]) => [now, id]));
      const open = async some => {
        const created = await this.api("POST", "/api/rules", some.map(({ id, ...rule }) => rule));
        some.forEach(({ id }, i) => this.renamed.set(first.get(id) ?? id, created[i].id));
      };
      // The relay takes at most 256 at a time, and all of them or none.
      for (let i = 0; i < rules.length; i += 256) {
        const some = rules.slice(i, i + 256);
        try { await open(some); } catch {
          // Another program has taken a port meanwhile. The others open all the same.
          for (const rule of some) {
            const id = first.get(rule.id) ?? rule.id, own = this.own.has(id);
            try { await retry(() => open([rule]), undefined, 50, own ? 6 : 1); } catch (error) {
              if (own) throw error;
              this.renamed.delete(id);
              this.lost.add(id);
            }
          }
        }
      }
    };
  }

  // For register(), see tinydock sink, mock and network
  // check(): throws while the VM is not ready.
  actions(vm, check = () => {}) {
    return {
      sink: ({ since }) => {
        if (!this.sink) throw new Error("this VM has no fake internet. Start one with --network sink, or use tinydock network sink");
        return { entries: this.sink.since(Number(since ?? 0)) };
      },
      mock: async ({ file, clear }) => {
        check();
        if (file) await this.setNetwork(vm, { file });
        if (clear) await this.setNetwork(vm, { file: undefined });
        return { file: this.file, rules: this.mocks.map(({ key, answers }) => ({ key, answers: answers.map(({ status, delay, fail }) => ({ status, delay, fail })) })), network: this.network ?? null };
      },
      record: async ({ on, hosts }) => {
        check();
        if (on) return { last: await this.startRecording(vm, hosts ? hosts.split(",") : []) };
        return { answers: await this.stopRecording() };
      },
      network: async ({ rules, clear }) => {
        check();
        let closed;
        if (rules !== undefined) closed = await this.setNetwork(vm, { network: rules });
        if (clear) closed = await this.setNetwork(vm, { network: undefined });
        return { network: this.network ?? null, mock: this.file, closed };
      },
    };
  }

  // Beside this.network, the text of --network that holds now
  file; // with the answers of the user
  mocks = [];

  // From now on. What is not given stays as it is. Returns how many connections it has cut.
  async setNetwork(vm, change) {
    const { network, file } = { network: this.network, file: this.file, ...change };
    const { EGRESS: egress, TINYDOCK_SINK: sink, TINYDOCK_SILENT: silent } = networkRules(network, { mock: file !== undefined });
    const mode = file !== undefined && !sink ? "some" : { 1: "all", some: "some" }[sink] ?? "off";
    const mocks = file === undefined ? [] : file === this.file && !("file" in change) ? this.mocks : readMocks(file, { some: mode === "some" });
    if (mode === "some") checkSome(mocks, file);
    const before = this.sink;
    await this.answer(mocks);
    const { closed } = await this.ask({ type: "network", mode, egress, silent: silent === "1" });
    Object.assign(this, { network, file, mocks });
    // The VM at an earlier checkpoint does not trust it yet, see trustAgain.
    if (this.sink && this.sink !== before) { this.sink.late = true; await this.sink.trust(vm); }
    return closed;
  }

  // Programs reach the real hosts, and what those answer is kept until stopRecording().
  async startRecording(vm, hosts = []) {
    if (this.recording) throw new Error("this VM is being recorded already");
    if (networkRules(this.network).TINYDOCK_SINK) throw new Error("with --network sink there are no real answers. Use tinydock network public first");
    const ports = [], names = hosts.map(host => {
      const [, name, port] = /^([^\s:/]+)(?::(\d+))?$/.exec(host) ?? [];
      if (!name || port > 65535) throw new Error(`${host} is not a host such as api.example.com, *.example.com or nas.local:8080`);
      if (port) ports.push(Number(port));
      return hostPattern(name);
    });
    const before = this.sink;
    this.recording = { answers: [], size: 0 };
    try {
      await this.ask({ type: "record", on: true, hosts: names, ports });
      if (this.sink !== before) { this.sink.late = true; await this.sink.trust(vm); }
    } catch (error) { this.recording = undefined; throw error; }
    return this.sink.since().at(-1)?.id ?? 0;
  }

  async stopRecording() {
    const { recording } = this;
    if (!recording) throw new Error("this VM is not being recorded");
    await this.ask({ type: "record", on: false });
    this.recording = undefined;
    return recording.answers;
  }

  async ask(message) {
    const id = randomUUID(), done = this.message(one => one.id === id && /-set$/.test(one.type), 10000, undefined, "the relay did not take the network rules");
    this.child.send({ ...message, id });
    return await done;
  }

  // Lists of answers begin at their first again, as after a reset of the VM.
  answer(mocks = this.mocks) { return this.ask({ type: "sink-rules", rules: mocks }); }

  async afterReset(vm) {
    if (this.mocks.length) await this.answer();
    if (this.sink?.late) await this.sink.trust(vm);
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

// Only for this user, and never larger than twice the limit: the older half goes at a start.
export function openLog(file, limit = 32 << 20) {
  try { if (fs.statSync(file).size > limit) fs.renameSync(file, file + ".old"); } catch {}
  const fd = fs.openSync(file, "a", 0o600);
  try { fs.fchmodSync(fd, 0o600); } catch {}
  return fd;
}
