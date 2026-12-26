#!/usr/bin/env node
// tinydock: boot Alpine + Docker in a WebAssembly x86_64 emulator, headless,
// and expose its Docker API on the host.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkpoints, forgetClosed } from "../lib/checkpoints.mjs";
import { Relay, networkRules } from "../lib/relay.mjs";
import { chooseDiskDriver, prepareDisk, lockDisk } from "../lib/disk.mjs";
import { openWarning } from "../lib/api-guard.mjs";
import { hostPaths } from "../lib/host-paths.mjs";
import { VM } from "../lib/vm.mjs";
import { startDockerProxy } from "../lib/docker-proxy.mjs";
import { AutoForward, hostPortProblem } from "../lib/autoforward.mjs";
import { checkEmulator, distOptions, MAX_GUEST_MEM, resolveBochs, resolveDist, jitDriver, jitOption } from "../lib/dist.mjs";
import { describeError, useEnvProxy } from "../lib/proxy-env.mjs";
import { chooseNameserver, chooseSearch, readResolvConf } from "../lib/host-dns.mjs";

if (process.argv[2] === "snapshot") {
  process.argv.splice(2, 1);
  useEnvProxy();
  // VMs that start together load their memory with Node's file threads, by
  // default only 4 for all of them. Node reads the number at the first use, so
  // the commands that we start do not see it.
  if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = Math.max(4, os.availableParallelism());
    await fs.promises.stat(".").catch(() => {});
    delete process.env.UV_THREADPOOL_SIZE;
  }
  await import("../lib/snapshot/cli.mjs");
  // Drain piped JSON and guest output before stopping the launcher.
  await Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise(resolve => stream.write("", resolve))));
  process.exit(process.exitCode ?? 0);
}

if (process.argv[2] === "cluster") {
  useEnvProxy();
  const { main } = await import("../lib/cluster/cli.mjs");
  await main(process.argv.slice(3));
  process.exit(process.exitCode ?? 0);
}

if (["checkpoint", "reset"].includes(process.argv[2])) {
  const { ask, dockerAddress } = await import("../lib/checkpoints.mjs");
  const command = process.argv[2];
  let opt;
  try {
    ({ values: opt } = parseArgs({ args: process.argv.slice(3), options: { "docker-port": { type: "string" }, "docker-host": { type: "string" } } }));
  } catch (error) {
    console.error(`tinydock ${command}: ${error.message.split(/\. |\n/)[0]}`);
    process.exit(2);
  }
  const at = dockerAddress(opt), { status, text, answer } = await ask({ ...at, path: "/tinydock/" + command });
  if (status !== 200) {
    console.error("[tinydock] " + (status && status !== 404 ? answer?.message ?? text
      : `no VM with checkpoints found at ${at.host}:${at.port}${status ? "" : ` (${text})`}. Set DOCKER_HOST or --docker-port.`));
    process.exit(1);
  }
  console.error(command === "checkpoint" ? `[tinydock] checkpoint made in ${(answer.ms / 1000).toFixed(1)} s, which takes ${Math.round(answer.bytes / 2 ** 20)} MiB of memory`
    : `[tinydock] back at the checkpoint after ${(answer.ms / 1000).toFixed(1)} s`);
  process.exit(0);
}

const HELP = `usage: tinydock [options]\n       tinydock cluster --help\n       tinydock snapshot --help
       tinydock checkpoint   remember the running VM as it is now: containers, their data and memory
       tinydock reset        go back to that, as often as you like. Both use DOCKER_HOST or --docker-port

  --disk FILE           persistent data disk image (Docker images, containers, volumes);
                        created sparse if missing. Without it, Docker data lives in RAM.
  --disk-driver NAME    virtio (default) or nbd. The same disk image works with both.
  --disk-size SIZE      size for a new disk image (default 20G)
  --disk-readonly       never write to the --disk image: changes stay in RAM and are lost
                        at exit. Several VMs can use one image, e.g. with images pulled.
  --share DIR           host directory to show in the guest at /mnt/host. Containers can mount
                        paths inside it as usual, such as ./config in a compose file
  --mem MIB             guest RAM in MiB (default 1536, max 8192)
  --jit                 translate the guest code that runs most to WebAssembly (experimental). Faster for
                        long work, and uses more memory. Also TINYDOCK_JIT=1
  --docker-port PORT    host port for the Docker API (default 2375)
  --docker-host ADDR    host address for the Docker API and forwarded ports (default 127.0.0.1)
  --port-range A-B      guest ephemeral range Docker picks published ports from (default 20000-29999)
  --no-docker           plain Alpine machine: no dockerd, faster boot
  --no-fast-pull        pull images inside the VM instead of on the host
  --no-autoforward      do not forward published container ports to the host
  --app                 launch the web console in a standalone browser window
  --web                 access the VM console and Docker dashboard via a local browser URL
  --no-console          do not attach the VM console (log it to ~/.tinydock/console.log)
  --network LIST        what the VM and its containers can reach: none, or a comma-separated list of
                        public (the internet), lan, IPv4 ranges and names such as *.example.com,
                        each with an optional :port. Without it, everything this computer can
  --dns ADDR            IPv4 DNS server for the VM (default: the host's resolver)
  --dns-search LIST     comma-separated DNS search domains (default: the host's; "" for none)
  --resolv-conf FILE    take the VM's DNS server and search domains from this file
  --relay-env K=V       extra rootlessRelay setting (repeatable)
  --dist DIR            VM image directory (default: ./dist of a local build, else the
                        release image, downloaded once to ~/.cache/tinydock/dist)
  -v, --verbose         log proxy/forwarding activity
  -h, --help

Emulator: tinydock-bochs, downloaded once to ~/.cache/tinydock/bochs (or TINYDOCK_BOCHS_DIR).
Console: exit, Ctrl-D or Ctrl-] shuts the VM down cleanly.`;

function usageError(message) {
  console.error(`tinydock: ${message}\nRun tinydock --help for the options.`);
  process.exit(2);
}
let opt;
try {
  ({ values: opt } = parseArgs({ options: {
    disk: { type: "string" },
    "disk-driver": { type: "string" },
    "disk-readonly": { type: "boolean", default: false },
    "disk-size": { type: "string", default: "20G" },
    share: { type: "string" },
    mem: { type: "string", default: "1536" },
    "docker-port": { type: "string", default: "2375" },
    "docker-host": { type: "string", default: "127.0.0.1" },
    "port-range": { type: "string", default: "20000-29999" },
    "no-docker": { type: "boolean", default: false },
    "no-fast-pull": { type: "boolean", default: false },
    "no-autoforward": { type: "boolean", default: false },
    app: { type: "boolean" },
    web: { type: "boolean" },
    "no-console": { type: "boolean", default: false },
    "relay-env": { type: "string", multiple: true, default: [] },
    network: { type: "string" },
    dns: { type: "string" },
    "dns-search": { type: "string" },
    "resolv-conf": { type: "string" },
    dist: { type: "string" },
    jit: { type: "boolean" },
    verbose: { type: "boolean", short: "v", default: false },
    help: { type: "boolean", short: "h", default: false },
  } }));
} catch (error) {
  // Node adds advice about positional arguments after the first sentence.
  usageError(/^Unexpected argument '([^']*)'/.exec(error.message)
    ? `Unknown command or argument ${/'([^']*)'/.exec(error.message)[1]}` : error.message.split(/\. |\n/)[0]);
}
if (opt.help) {
  console.log(HELP);
  process.exit(0);
}

try { networkRules(opt.network); } catch (error) { usageError(`--network: ${error.message}`); }

if (opt["disk-driver"] !== undefined && (!opt.disk || !["nbd", "virtio"].includes(opt["disk-driver"]))) {
  console.error("--disk-driver requires --disk and must be nbd or virtio");
  process.exit(1);
}

// cmd.exe and PowerShell pass "~" through unexpanded; POSIX shells already
// expanded it, so this only changes arguments that still start with "~".
if (opt["disk-readonly"] && !opt.disk) {
  console.error("--disk-readonly requires --disk");
  process.exit(2);
}
for (const key of ["disk", "share", "dist", "resolv-conf"]) {
  if (/^~(?=$|[\\/])/.test(opt[key] ?? "")) opt[key] = path.join(os.homedir(), opt[key].slice(1));
}

const stateDir = path.join(os.homedir(), ".tinydock");
const cacheDir = path.join(os.homedir(), ".cache", "tinydock", "layers");
fs.mkdirSync(stateDir, { recursive: true });

if (opt.app) opt.web = true;
if (opt.web && opt["no-console"]) {
  console.error("--web or --app cannot be combined with --no-console");
  process.exit(1);
}
let startWeb;
if (opt.web) {
  try {
    ({ startWeb } = await import("../lib/web/server.mjs"));
  } catch (error) {
    console.error(`Cannot load --web. Install with npm install --include=optional. ${error.message}`);
    process.exit(1);
  }
}
const attach = !opt.web && !opt["no-console"];
const tty = attach && process.stdin.isTTY;
// Status lines go to stderr; with a raw console they need \r\n.
const say = (msg) => process.stderr.write(opt.web ? `[tinydock] ${msg}\n` : `\r\x1b[2m[tinydock]\x1b[0m ${msg}\r\n`);
const log = opt.verbose ? say : () => {};
const mem = Number(opt.mem);
if (!Number.isInteger(mem) || mem < 64 || mem > MAX_GUEST_MEM) {
  say(`--mem must be a whole number of MiB from 64 to ${MAX_GUEST_MEM}`);
  process.exit(2);
}
// The guest takes host memory as it uses its RAM, and Linux caches files in it.
const hostMem = Math.floor(os.totalmem() / 2 ** 20), freeMem = Math.floor(os.freemem() / 2 ** 20);
if (mem > hostMem) {
  say(`--mem ${mem} is more than this computer's ${hostMem} MiB of RAM`);
  process.exit(2);
}
if (mem > freeMem) say(`warning: --mem ${mem}, but only ${freeMem} MiB of RAM is available on this computer`);

const openly = !opt["no-docker"] && openWarning(opt["docker-host"]);
if (openly) say(openly);
// Check now instead of after the boot.
const dockerPort = Number(opt["docker-port"]);
if (!opt["no-docker"]) {
  if (!/^\d+$/.test(opt["docker-port"]) || dockerPort < 1 || dockerPort > 65535) {
    usageError("--docker-port must be a number from 1 to 65535");
  }
  const reason = await hostPortProblem(dockerPort, "tcp", opt["docker-host"]);
  if (reason) {
    say(reason === "EADDRINUSE" ? `port ${dockerPort} is in use, perhaps by another tinydock or Docker. Choose another with --docker-port.`
      : `cannot listen on ${opt["docker-host"]}:${dockerPort}: ${reason}. Check --docker-host and --docker-port.`);
    process.exit(1);
  }
}

useEnvProxy(process.env, { say, log });

let distDir, bochsDir;
try {
  distDir = await resolveDist({ ...distOptions(), explicit: opt.dist, say, log });
} catch (e) {
  say(`cannot get the VM image: ${describeError(e)}`);
  process.exit(1);
}
try {
  checkEmulator();
  bochsDir = await resolveBochs({ say, log });
  if (jitOption(opt.jit)) jitDriver(bochsDir);
} catch (e) {
  say(`cannot get the emulator: ${describeError(e)}`);
  process.exit(1);
}

let shareDir = null;
if (opt.share) {
  shareDir = path.resolve(opt.share);
  if (!fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory()) {
    say(`--share: ${shareDir} is not a directory`);
    process.exit(1);
  }
}

let disk = null, diskLock;
if (opt.disk) {
  try {
    // Check before creating an image. An unformatted file cannot be reopened.
    const { virtio, note } = chooseDiskDriver(opt["disk-driver"], distDir, bochsDir);
    if (note) say(note);
    disk = prepareDisk(opt.disk, opt["disk-size"], { readOnly: opt["disk-readonly"] });
    disk.virtio = virtio;
    diskLock = await lockDisk(disk, { shared: disk.overlay,
      onLost: () => say(`${disk.path} was opened for writing by another instance: restart this VM`) });
    if (disk.fresh) say(`created ${disk.path} (${opt["disk-size"]}, sparse)`);
  } catch (e) {
    say(`--disk: ${e.message}`);
    process.exit(1);
  }
}

const relayEnv = Object.fromEntries(opt["relay-env"].map((kv) => kv.split(/=(.*)/s).slice(0, 2)));
let nameserver, search;
try {
  const conf = opt["resolv-conf"] ? readResolvConf(path.resolve(opt["resolv-conf"])) : undefined;
  nameserver = chooseNameserver({ flag: opt.dns, conf, relayEnv });
  search = chooseSearch({ flag: opt["dns-search"], conf });
} catch (e) {
  say(e.message);
  process.exit(2);
}
relayEnv.DNS_SERVER_IP = nameserver.ip;
Object.assign(relayEnv, networkRules(opt.network));
if (nameserver.source === "fallback") {
  say(`no usable host DNS server (${nameserver.found.join(", ") || "none listed"}); the VM uses ${nameserver.ip}. Set one with --dns.`);
} else {
  log(`DNS for the VM: ${nameserver.ip} (${nameserver.source})`);
}
if (search.list.length) log(`DNS search for the VM: ${search.list.join(" ")} (${search.source})`);
const relay = await new Relay({ env: relayEnv, logFile: path.join(stateDir, "relay.log") }).start();

const portRange = opt["port-range"].replace(/[^0-9-]/g, "");
const cmdline = [
  "TD_AGENT=1",
  opt.web ? "TD_WEB=1 COLORTERM=truecolor" : "",
  `TD_PORTRANGE=${portRange}`,
  search.list.length ? `TD_DNS_SEARCH=${search.list.join(",")}` : "",
  disk ? `TD_DISK_SIZE=${disk.size}` : "",
  disk?.fresh ? "TD_DISK_NEW=1" : "",
  shareDir ? "TD_SHARE=1" : "",
  opt["no-docker"] ? "NODOCKER=1" : "",
].filter(Boolean).join(" ");

const vm = new VM({ distDir, mem, cmdline, netUrl: relay.wsUrl, disk, shareDir, bochsDir, jit: opt.jit }).start();
if (!opt.web) {
  const output = attach ? process.stdout : fs.createWriteStream(path.join(stateDir, "console.log"));
  vm.on("console", (d) => output.write(d));
}
vm.on("log", (m) => log(m));
vm.on("halt", () => shutdown(0)); // console shell exited
vm.on("error", (e) => { say(`emulator error: ${e.stack || e}`); shutdown(1); });

let shuttingDown = false;
let proxy, autoforward, web;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (tty) process.stdin.setRawMode(false);
  web?.close();
  say("shutting down...");
  await autoforward?.stop().catch(() => {});
  proxy?.close();
  if (vm.info && !vm.failure) {
    const done = vm.run("td-shutdown").then((r) => log(`guest shutdown (rc ${r.rc}): ${r.output.trim().replace(/\n/g, "; ")}`));
    try {
      await Promise.race([done, new Promise((_, reject) =>
        setTimeout(() => reject(new Error("guest shutdown timed out")), 120000))]);
    } catch (e) {
      say(`guest shutdown failed: ${e.message}`);
      code = 1;
    }
  }
  await vm.terminate();
  // The launcher owns the fd and can flush it even after a worker crash.
  if (disk) {
    try {
      if (!disk.overlay) fs.fsyncSync(disk.fd);
    } catch (e) {
      say(`disk flush failed: ${e.message}`);
      code = 1;
    } finally {
      fs.closeSync(disk.fd);
      diskLock.close();
    }
  }
  relay.stop();
  process.exit(code);
}

if (attach) {
  if (tty) process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => {
    if (d.includes(0x1d)) return shutdown(0); // Ctrl-]
    vm.write(d);
  });
  if (process.stdout.isTTY) {
    const resize = () => vm.resize(process.stdout.columns, process.stdout.rows);
    process.stdout.on("resize", resize);
    resize();
  }
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

say(`booting (mem ${mem} MiB, ${opt["no-docker"] ? "no Docker" : disk ? `disk ${disk.path}${disk.overlay ? ", changes in RAM" : ""}` : "Docker data in RAM"})${attach ? "; exit or Ctrl-] to stop" : ""}`);
const t0 = Date.now();
try {
  if (startWeb) {
    web = await startWeb({ vm, mem, docker: !opt["no-docker"], shutdown });
    say(`Browser console (keep this URL private): ${web.url}`);
    if (opt.app) {
      const { openWindow } = await import("../lib/web/window.mjs");
      openWindow(web.url, say).catch(error => say(`Cannot open window: ${error.message}. Open the URL manually.`));
    }
  }
  const info = await vm.ready;
  if (!shuttingDown) await onReady(info);
} catch (e) {
  if (!shuttingDown) {
    say(`startup failed: ${e.message}`);
    await shutdown(1);
  }
}

async function onReady(info) {
  if (disk && info.data !== "disk") {
    say(`cannot mount ${disk.path} for persistent storage. Check the disk image or use a new path.`);
    await shutdown(1);
  }
  const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
  if (opt["no-docker"]) {
    say(`ready in ${elapsed()}s: VM ${info.ip}${shareDir ? `, ${shareDir} at /mnt/host` : ""}`);
  } else {
    if (!info.docker || info.docker === "none") throw new Error("Docker did not start in the guest");
    vm.run(forgetClosed).catch(() => {});
    const { host_port: upstreamPort } = await relay.forwardLocal(info.ip, 2375);

    if (!opt["no-autoforward"]) {
      autoforward = new AutoForward({ relay, vmIp: info.ip, upstreamPort, bind: opt["docker-host"], log, warn: say });
    }
    try {
      proxy = await startDockerProxy({
        listenPort: dockerPort, listenHost: opt["docker-host"], upstreamPort, vm,
        fastPullEnabled: !opt["no-fast-pull"], cacheDir, log,
        checkPorts: async id => autoforward?.portProblem(id),
        mapMounts: hostPaths(shareDir),
        checkpoints: checkpoints({ vm, relay, ip: info.ip, disk, forwards: () => autoforward }),
      });
    } catch (e) {
      say(`cannot listen on ${opt["docker-host"]}:${dockerPort}: ${e.message} (use --docker-port)`);
      await shutdown(1);
    }
    await autoforward?.start();
    web?.setDockerPort(upstreamPort, autoforward, proxy);
    say(`ready in ${elapsed()}s: Docker ${info.docker}, data on ${info.data}, VM ${info.ip}${shareDir ? `, ${shareDir} at /mnt/host` : ""}`);
    const dockerHost = `tcp://${opt["docker-host"]}:${dockerPort}`;
    // Windows has no single shell syntax: show cmd.exe and PowerShell.
    say(process.platform === "win32"
      ? `set DOCKER_HOST=${dockerHost}   (PowerShell: $env:DOCKER_HOST="${dockerHost}")`
      : `export DOCKER_HOST=${dockerHost}`);
  }
}
