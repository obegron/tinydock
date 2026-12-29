// tinydock: boot Alpine + Docker in a WebAssembly x86_64 emulator, headless,
// and expose its Docker API on the host.
import { clockAction } from "./clock.mjs";
import { mountShared, shareAction } from "./shared-folder.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandProblem, DOCKER_HELP, mebibytes, onPath, parse, didYouMean, say, setting, splitCommand, terminal, usageError } from "./cli.mjs";
import { checkpoints, dockerReady } from "./checkpoints.mjs";
import { keepSystem } from "./keep-system.mjs";
import { detach, detached, detachedReady, onAbandoned } from "./detach.mjs";
import { readMocks } from "./mock.mjs";
import { Relay, describeNetwork, networkRules, trustInContainer } from "./relay.mjs";
import { chooseDiskDriver, openDisk, lockDisk } from "./disk.mjs";
import { openWarning } from "./api-guard.mjs";
import { guestFolder, hostPaths } from "./host-paths.mjs";
import { offerCompose } from "./compose.mjs";
import { openSession, runSession } from "./exec.mjs";
import { ALL_IN_ONE, checkName, register } from "./registry.mjs";
import { VM } from "./vm.mjs";
import { dashboard } from "./web/open.mjs";
import { rememberMachine } from "./machines.mjs";
import { startDockerProxy } from "./docker-proxy.mjs";
import { AutoForward, busyPorts, hostPortProblem, portChooser } from "./autoforward.mjs";
import { BOCHS, checkEmulator, distOptions, IMAGE, MAX_GUEST_MEM, resolveBochs, resolveDist, jitDriver, jitFlag, jitOption } from "./dist.mjs";
import { describeError, restartWithProxy, useEnvProxy } from "./proxy-env.mjs";
import { pcapHeader, pcapRecord } from "./capture.mjs";
import { dockerEnv, runSuite } from "./snapshot/tests.mjs";
import { chooseNameserver, chooseSearch, readResolvConf } from "./host-dns.mjs";

const [first, ...others] = process.argv.slice(2);
if (first === "guide") {
  if (others.length && (others.length > 1 || others[0] !== "--skill")) usageError("guide takes no arguments, except --skill for a file that tells agents about tinydock");
  process.stdout.write(fs.readFileSync(new URL(others.length ? "../skills/tinydock/SKILL.md" : "../docs/agents.md", import.meta.url)));
  process.exit(0);
}
if (["version", "--version", "-V"].includes(first)) {
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
  console.log(`tinydock ${version} (VM image ${IMAGE.version}, emulator ${BOCHS.version}, Node.js ${process.versions.node})`);
  process.exit(0);
}

const restarted = ["snapshot", "cluster", "ui"].includes(first) || !first || first.startsWith("-") ? await restartWithProxy() : undefined;
if (restarted !== undefined) process.exit(restarted);
if (first === "snapshot") {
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
  await import("./snapshot/cli.mjs");
  // Drain piped JSON and guest output before stopping the launcher.
  await Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise(resolve => stream.write("", resolve))));
  process.exit(process.exitCode ?? 0);
}

if (first === "cluster") {
  useEnvProxy();
  const { main } = await import("./cluster/cli.mjs");
  await main(others);
  process.exit(process.exitCode ?? 0);
}

if (first === "learn") {
  const { main } = await import("./learn/cli.mjs");
  process.exit(await main(others));
}

if (first === "ui") {
  const { main } = await import("./ui/cli.mjs");
  process.exit(await main(others));
}

if (["list", "ls", "start", "env", "exec", "wait", "inspect", "why", "trace", "net", "capture", "sink", "mock", "record", "network", "slow", "link", "share", "clock", "pause", "resume", "stop", "checkpoint", "reset", "diff"].includes(first)) {
  const commands = await import("./vms.mjs");
  process.exit(await commands[first === "ls" ? "list" : first](others));
}

const COMMANDS = ["learn", "ui", "list", "start", "env", "exec", "wait", "inspect", "why", "trace", "net", "capture", "sink", "mock", "record", "network", "slow", "link", "share", "clock", "pause", "resume", "stop", "checkpoint", "reset", "diff", "cluster", "snapshot", "guide", "version", "help"];
if (first && !first.startsWith("-") && first !== "help") usageError(`unknown command ${first}${didYouMean(first, COMMANDS)}`);

const HELP = `usage: tinydock [options]                  start a Linux VM with Docker. Ctrl-C stops it
       tinydock [options] -- COMMAND       start it, run COMMAND on this computer with DOCKER_HOST
                                           set, stop, and exit with its result
       tinydock learn                      short lessons on real machines, step by step
       tinydock ui                         a page to start, open and stop VMs and snapshots
       tinydock list                       the VMs that run now
       tinydock exec [COMMAND]             a shell in a running VM, or one command
       tinydock wait [NAME | PORT | URL]   until servers in it really answer
       tinydock inspect                    what runs in a VM, what it uses, and what looks wrong.
                                           With --watch 1m: what grows, and when it is full
       tinydock why CONTAINER              why it hangs: what it waits for, and on whom
       tinydock trace CONTAINER            what a container does now: files, connections, errors
       tinydock net [CONTAINER]            which addresses it contacts, and what was refused
       tinydock capture [FILTER]           every packet of a VM, seen from outside it
       tinydock sink                       what a VM with --network sink sent, and to whom
       tinydock mock FILE                  how web addresses answer it from now on
       tinydock record FILE                keep what real addresses answer, for tinydock mock
       tinydock network LIST               what it can reach from now on
       tinydock slow CONTAINER             give one container a slow or broken network or disk
       tinydock link NAME NAME             let two VMs reach each other, over a good or a bad line
       tinydock share DIR                  show it a folder of this computer, at /mnt/host
       tinydock clock TIME                 set its clock: "2026-12-28 23:59", +3d, or now
       tinydock pause | resume             stop a whole VM with its clock, and go on
       tinydock stop [NAME]                stop one that runs in the background or elsewhere
       tinydock start NAME                 start one again that has stopped, if it has a --disk
       tinydock env [NAME]                 the line that sets DOCKER_HOST, for a new shell
       tinydock checkpoint | reset [NAME]  remember the running VM, and go back to it
       tinydock diff                       what has changed in the VM since the checkpoint
       tinydock snapshot --help            save a prepared VM, and start copies in about a second
       tinydock cluster --help             several VMs as one Docker, or Kubernetes
       tinydock guide                      how to use all this, for agents and people. With
                                           --skill, a file that tells agents when to use it

Ways in
  --shell           open a shell in the VM here. Leaving it stops the VM
  --web             the VM's terminal and a Docker dashboard in the browser
  --app             the same in a window of its own

Set it up
  -d, --detach      run in the background: returns when the VM is ready. See tinydock stop
  --name NAME       a name for this VM, for list, exec and stop (default tinydock)
  --disk FILE       keep images, containers and volumes in FILE, created if missing. With
                    --no-docker: the whole system, with its programs and your files.
                    Without it they are in memory, and lost when tinydock stops
  --share DIR       a folder of this computer to show in the VM at /mnt/host. Containers can
                    mount paths inside it as usual, such as ./config in a Compose file
  --mem SIZE        memory of the VM, such as 2g (default 1536m, at most 8g)
  --port PORT       port of the Docker API on this computer (default 2375). 0: a free one,
                    see tinydock env and tinydock list --json
  --network LIST    what the VM and its containers can reach: none, or a list of public (the
                    internet), lan, IPv4 ranges and names such as *.example.com, each with an
                    optional :port. Without it, everything that this computer can. Others are
                    refused, or with silent in the list never answer. With sink,
                    nothing leaves: tinydock answers and records every connection
  --mock FILE       --network sink with answers of your own, or together with another
                    --network only for the hosts in FILE. See tinydock mock --help
  --no-docker       plain Linux without Docker, which starts faster
  --no-jit          do not translate the code that runs most. Long work takes several times as
                    long then, and up to 350 MiB less of this computer's memory

  -v, --verbose     -h, --help     --version     --help-all for all options`;
const MORE = `

All other options
  --bind ADDR           address for the Docker API and published ports (default 127.0.0.1).
                        The API has no password: with another address, others can use it too
  --disk-size SIZE      size of a new disk image (default 20G)
  --disk-readonly       never write to the --disk image: changes stay in memory and are lost
                        at exit. Several VMs can use one image, e.g. with images pulled
  --port-range A-B      ports that Docker picks for -P (default 20000-29999)
  --dns ADDR            IPv4 DNS server for the VM (default: this computer's)
  --dns-search LIST     comma-separated DNS search domains (default: this computer's; "" for none)
  --resolv-conf FILE    take the DNS server and search domains from this file

The computer inside
  --kernel-args TEXT    more settings for its Linux kernel, such as "mem=256M maxcpus=1"
  --boot-log            show what the kernel says while it starts, even if it stops early
  --capture FILE        record every packet from the first one on, for Wireshark or tcpdump.
                        For a VM that runs, see tinydock capture --help

For finding faults. These can change at any time
  --dist DIR            VM image directory (default: ./dist of a local build, else the
                        release image, downloaded once). Also TINYDOCK_DIST
  --disk-driver NAME    virtio (default) or nbd. The same disk image works with both
  --no-fast-pull        pull images inside the VM instead of on this computer
  --no-autoforward      do not open published container ports on this computer
  --relay-env K=V       extra rootlessRelay setting (repeatable)

Environment: TINYDOCK_JIT=0 is --no-jit. TINYDOCK_BOCHS_DIR is a local build of the emulator.
Exit codes: 0 stopped, 1 failed, 2 wrong command line, 130 interrupted; else COMMAND's or the shell's.`;

const { args: own, command } = splitCommand(process.argv.slice(2).filter((arg, i) => i > 0 || arg !== "help"));
if (first === "help" || own.includes("--help-all")) {
  console.log(own.includes("--help-all") ? HELP + MORE : HELP);
  process.exit(0);
}
const { values: opt } = parse({ args: own, help: HELP, options: {
  name: { type: "string" },
  detach: { type: "boolean", short: "d" },
  disk: { type: "string" },
  "disk-driver": { type: "string" },
  "disk-readonly": { type: "boolean", default: false },
  "disk-size": { type: "string", default: "20G" },
  share: { type: "string" },
  mem: { type: "string", default: "1536" },
  port: { type: "string", default: "2375" },
  bind: { type: "string", default: "127.0.0.1" },
  "port-range": { type: "string", default: "20000-29999" },
  "no-docker": { type: "boolean", default: false },
  "no-fast-pull": { type: "boolean", default: false },
  "no-autoforward": { type: "boolean", default: false },
  app: { type: "boolean" },
  web: { type: "boolean" },
  shell: { type: "boolean" },
  "relay-env": { type: "string", multiple: true, default: [] },
  network: { type: "string" },
  mock: { type: "string" },
  dns: { type: "string" },
  "dns-search": { type: "string" },
  "resolv-conf": { type: "string" },
  dist: { type: "string", default: process.env.TINYDOCK_DIST },
  jit: { type: "boolean" }, "no-jit": { type: "boolean" },
  "kernel-args": { type: "string" },
  "boot-log": { type: "boolean" },
  capture: { type: "string" },
  verbose: { type: "boolean", short: "v", default: false },
} });
if (command && opt.shell) usageError("--shell and -- COMMAND cannot be used together");
if (opt.detach && (command || opt.shell)) usageError(`--detach cannot be used with ${command ? "-- COMMAND" : "--shell"}`);
if (opt.name !== undefined) try { checkName(opt.name); } catch (error) { usageError(error.message); }
const range = /^(\d+)-(\d+)$/.exec(opt["port-range"])?.slice(1).map(Number);
if (!range || range[0] < 1024 || range[1] > 65535 || range[0] >= range[1]) usageError("--port-range must be two ports from 1024 to 65535, such as 20000-29999");

if (opt.mock !== undefined) {
  opt.network ??= "sink";
  opt.mock = path.resolve(opt.mock);
  try { readMocks(opt.mock, { some: opt.network !== "sink" }); } catch (error) { usageError(`--mock: ${error.message}`); }
}
try { networkRules(opt.network); } catch (error) { usageError(`--network: ${error.message}`); }

if (opt["disk-driver"] !== undefined && (!opt.disk || !["nbd", "virtio"].includes(opt["disk-driver"]))) {
  usageError("--disk-driver requires --disk and must be nbd or virtio");
}

// cmd.exe and PowerShell pass "~" through unexpanded; POSIX shells already
// expanded it, so this only changes arguments that still start with "~".
if (/[^\x20-\x7e]/.test(opt["kernel-args"] ?? "") || opt["kernel-args"]?.length > 1000) usageError("--kernel-args must be one line of plain text, up to 1000 characters");
if (opt["disk-readonly"] && !opt.disk) {
  usageError("--disk-readonly requires --disk");
}
for (const key of ["disk", "share", "dist", "resolv-conf", "capture"]) {
  if (/^~(?=$|[\\/])/.test(opt[key] ?? "")) opt[key] = path.join(os.homedir(), opt[key].slice(1));
}

const stateDir = path.join(os.homedir(), ".tinydock");
const cacheDir = path.join(os.homedir(), ".cache", "tinydock", "layers");
fs.mkdirSync(stateDir, { recursive: true });

if (opt.app) opt.web = true;
if (opt.web) {
  try {
    await import("./web/server.mjs");
  } catch (error) {
    console.error(`Cannot load --web. Install with npm install --include=optional. ${error.message}`);
    process.exit(1);
  }
}
const log = opt.verbose ? say : () => {};
const mem = mebibytes(opt.mem);
if (!(mem >= 64 && mem <= MAX_GUEST_MEM)) usageError(`--mem must be from 64 MiB to ${MAX_GUEST_MEM} MiB, such as 2048 or 2g`);
// The guest takes host memory as it uses its RAM, and Linux caches files in it.
const hostMem = Math.floor(os.totalmem() / 2 ** 20), freeMem = Math.floor(os.freemem() / 2 ** 20);
if (mem > hostMem) {
  say(`--mem ${mem} is more than this computer's ${hostMem} MiB of RAM`);
  process.exit(2);
}
// With --detach, the process that goes on says it.
if (mem > freeMem && !opt.detach) say(`warning: --mem ${mem}, but only ${freeMem} MiB of RAM is available on this computer`);

const openly = !opt["no-docker"] && openWarning(opt.bind);
if (openly) say(openly);
// Check now instead of after the boot.
let dockerPort = Number(opt.port); // 0: a free one, which is known when it listens
if (!opt["no-docker"]) {
  if (!/^\d+$/.test(opt.port) || dockerPort > 65535) {
    usageError("--port must be a number up to 65535");
  }
  const reason = dockerPort && await hostPortProblem(dockerPort, "tcp", opt.bind);
  if (reason) {
    say(reason === "EADDRINUSE" ? `port ${dockerPort} is in use, perhaps by another tinydock or Docker. Choose another with --port.`
      : `cannot listen on ${opt.bind}:${dockerPort}: ${reason}. Check --bind and --port.`);
    process.exit(1);
  }
}

let shareDir = null;
if (opt.share) {
  shareDir = path.resolve(opt.share);
  if (!fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory()) {
    say(`--share: ${shareDir} is not a directory`);
    process.exit(1);
  }
}
const problem = command && commandProblem(command);
if (problem) { say(problem); process.exit(127); }
if (opt.detach) process.exit(await detach(process.argv.slice(2), opt.name ?? `${opt["no-docker"] ? "linux" : "port-" + opt.port}-${process.pid}`));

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
  opt.jit = jitFlag(opt);
  if (jitOption(opt.jit, bochsDir)) jitDriver(bochsDir);
} catch (e) {
  say(`cannot get the emulator: ${describeError(e)}`);
  process.exit(1);
}

let disk = null, diskLock;
if (opt.disk) {
  try {
    // Check before creating an image. An unformatted file cannot be reopened.
    const { virtio, note } = chooseDiskDriver(opt["disk-driver"], distDir, bochsDir);
    if (note) say(note);
    disk = await openDisk(opt.disk, opt["disk-size"], { readOnly: opt["disk-readonly"], say });
    disk.virtio = virtio;
    diskLock = await lockDisk(disk, { shared: disk.overlay,
      onLost: () => say(`${disk.path} was opened for writing by another instance: restart this VM`) });
    if (disk.fresh) say(`created ${disk.path} (${opt["disk-size"]}${disk.whole ? "" : ", but it only takes the room that is used"})`);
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
Object.assign(relayEnv, networkRules(opt.network, { mock: opt.mock !== undefined }));
if (nameserver.source === "fallback") {
  say(`no usable host DNS server (${nameserver.found.join(", ") || "none listed"}); the VM uses ${nameserver.ip}. Set one with --dns.`);
} else {
  log(`DNS for the VM: ${nameserver.ip} (${nameserver.source})`);
}
if (search.list.length) log(`DNS search for the VM: ${search.list.join(" ")} (${search.source})`);
const relay = await new Relay({ env: relayEnv, network: opt.network, logFile: path.join(stateDir, "relay.log") }).start();

const cmdline = [
  "TD_AGENT=1",
  "TD_WEB=1 COLORTERM=truecolor", // the console is for a page, which can open at any time
  `TD_PORTRANGE=${opt["port-range"]}`,
  search.list.length ? `TD_DNS_SEARCH=${search.list.join(",")}` : "",
  disk ? `TD_DISK_SIZE=${disk.size}` : "",
  disk?.fresh ? "TD_DISK_NEW=1" : "",
  shareDir ? "TD_SHARE=1" : "",
  opt["no-docker"] ? "NODOCKER=1" : "",
].filter(Boolean).join(" ");

const vm = new VM({ distDir, mem, cmdline, netUrl: relay.wsUrl, disk, shareDir, bochsDir, jit: opt.jit, kernelArgs: opt["kernel-args"], bootLog: opt["boot-log"] });
if (opt.capture) {
  let file;
  try { file = fs.openSync(opt.capture, "w", 0o600); } catch (error) { say(`cannot write ${opt.capture}: ${error.message}`); relay.stop(); process.exit(1); }
  fs.writeSync(file, pcapHeader());
  vm.watchPackets(packet => fs.writeSync(file, pcapRecord(packet)));
}
vm.on("boot-log", line => { if (!vm.info) if (detached) say(line); else console.error(line); });
vm.start();
if (!opt.web) {
  const output = fs.createWriteStream(path.join(stateDir, "console.log"));
  vm.on("console", (d) => output.write(d));
}
vm.on("log", (m) => log(m));
vm.on("halt", () => shutdown(0));
vm.on("error", (e) => { say(`emulator error: ${e.stack || e}`); shutdown(1); });

const t0 = Date.now();
let shuttingDown = false;
let proxy, autoforward, web, upstream, entry, session, running;
const interrupted = Promise.withResolvers(); // ends the command
const page = dashboard(async () => {
  const { startWeb } = await import("./web/server.mjs"), { list } = await import("./snapshot/list.mjs"), { Copies } = await import("./snapshot/copies.mjs");
  web = await startWeb({ vm, mem, name: entry.name, docker: !opt["no-docker"], shutdown, snapshots: () => list({ dist: distDir }),
    copies: new Copies({ dist: distDir, jit: opt.jit, network: opt.network }) });
  if (upstream) web.setDockerPort(upstream, autoforward, proxy);
  if (vm.info) vm.write(Buffer.from("\r")); // shows the prompt again
  return web;
});
let powerCut = false, remember = () => {};
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  interrupted.resolve(new Error("tinydock is shutting down"));
  await running?.catch(() => {});
  session?.destroy();
  terminal.raw = false;
  web?.close();
  say("shutting down...");
  await autoforward?.stop().catch(() => {});
  proxy?.close();
  if (vm.info && !vm.failure && !powerCut) {
    if (vm.paused) await vm.resume().catch(() => {});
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
  entry?.close();
  process.exit(code);
}

const stopped = () => shutdown(command || !vm.info ? 130 : 0);
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, stopped);
onAbandoned(stopped);

const apiAddress = () => opt["no-docker"] || !dockerPort ? undefined : `tcp://${opt.bind}:${dockerPort}`;
let dockerHost = apiAddress();
const state = { state: "starting" };
let steps;
function step(name, options) {
  if (state.state !== "ready") throw new Error("the VM is still starting");
  return steps[name](options);
}
try {
  entry = await register({ name: opt.name,
    info: () => ({ type: "vm", started: t0, dockerHost, shareDir, disk: disk?.path, network: relay.network, mock: relay.file, clockOffset: vm.clockOffset, busyPorts: busyPorts(autoforward), web: web?.url && true, vms: [{ state: vm.paused ? "paused" : state.state, mem }] }),
    capture: (_, ...args) => vm.watchPackets(...args),
    links: vm.links,
    session: async () => {
      if (state.state !== "ready") throw new Error("the VM is still starting");
      if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
      return openSession(vm, relay, vm.info.ip);
    },
    actions: {
      stop: async ({ power }) => {
        if (power === "cut") { powerCut = true; await vm.terminate(); }
        setTimeout(stopped, 50);
      },
      checkpoint: ({ name }) => step("checkpoint", { name, compare: true }),
      checkpoints: ({ drop }) => step("list", { drop }),
      diff: ({ name, to }) => step("diff", { name, to }),
      reset: ({ name, clock }) => step("reset", { name, clock }),
      web: () => page.open(),
      share: options => {
        if (state.state !== "ready") throw new Error("the VM is still starting");
        return shareAction(() => [vm], dir => { shareDir = dir; remember(); })(options);
      },
      clock: options => {
        if (state.state !== "ready") throw new Error("the VM is still starting");
        return clockAction(() => [vm])(options);
      },
      ...relay.actions(vm, () => { if (state.state !== "ready") throw new Error("the VM is still starting"); if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume"); }),
      pause: async () => {
        if (state.state !== "ready") throw new Error("the VM is still starting");
        await vm.pause();
      },
      resume: async () => {
        if (!vm.paused) return;
        await vm.resume();
        // The time of day went on meanwhile.
        await vm.run("tdio clock 2>/dev/null || hwclock -s -u");
      },
    } });
} catch (error) {
  say(error.message);
  await shutdown(1);
}
say(`starting ${entry.name}: ${opt["no-docker"] ? "Linux without Docker" : "Linux with Docker"}, ${mem} MiB of memory${disk ? `, disk ${disk.path}${disk.overlay ? " (changes stay in memory)" : ""}` : ""}`);
try {
  if (opt.web) {
    await page.open();
    say(`Browser console (keep this URL private): ${web.url}`);
    if (opt.app) {
      const { openWindow } = await import("./web/window.mjs");
      openWindow(web.url, say).catch(error => say(`Cannot open window: ${error.message}. Open the URL manually.`));
    }
  }
  const slow = setTimeout(() => say(`the VM is still not ready after a minute${opt["boot-log"] ? "" : ". --boot-log shows what its kernel says"}`), 60000).unref();
  const info = await vm.ready;
  clearTimeout(slow);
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
  steps = checkpoints({ vm, relay, ip: info.ip, disk, forwards: () => autoforward, after: () => mountShared(vm) });
  if (relay.sink) await relay.sink.trust(vm);
  if (opt.mock) await relay.setNetwork(vm, { file: opt.mock });
  const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
  if (opt["no-docker"]) {
    if (disk) await keepSystem(vm);
  } else {
    if (!info.docker || info.docker === "none") throw new Error("Docker did not start in the guest");
    vm.run(`${offerCompose}\n${dockerReady}`).catch(() => {});
    const { host_port: upstreamPort } = await relay.forwardLocal(info.ip, 2375);

    if (!opt["no-autoforward"]) {
      autoforward = new AutoForward({ relay, vmIp: info.ip, upstreamPort, bind: opt.bind, log, warn: say });
    }
    try {
      proxy = await startDockerProxy({
        listenPort: dockerPort, listenHost: opt.bind, upstreamPort, vm,
        fastPullEnabled: !opt["no-fast-pull"], cacheDir, log, say: command ? say : undefined, gate: relay.requests,
        checkPorts: async id => autoforward?.portProblem(id),
        choosePorts: opt["no-autoforward"] ? undefined : portChooser({ range, bind: opt.bind }),
        mapMounts: hostPaths(() => shareDir), change: config => { if (relay.sink) trustInContainer(config); },
      });
      dockerPort = proxy.address().port;
      dockerHost = apiAddress();
    } catch (e) {
      say(`cannot listen on ${opt.bind}:${dockerPort}: ${e.message} (use --port)`);
      await shutdown(1);
    }
    await autoforward?.start();
    upstream = upstreamPort;
    web?.setDockerPort(upstream, autoforward, proxy);
  }
  state.state = "ready";
  vm.links.ready({ ip: info.ip, docker: !opt["no-docker"] });
  remember = () => disk && !disk.overlay && rememberMachine({ type: "vm", name: entry.name, disk: disk.path, mem, share: shareDir ?? undefined, network: opt.network, port: dockerPort, bind: opt.bind, docker: !opt["no-docker"], jit: opt.jit, kernelArgs: opt["kernel-args"], mock: opt.mock });
  remember();
  say(`ready in ${elapsed()}s: ${opt["no-docker"] ? "Linux" : `Docker ${info.docker}`}, ${info.ip ? `VM ${info.ip}` : "but its network does not work: it got no address"}${shareDir ? `, ${shareDir} at /mnt/host` : ""}`);
  if (opt.network !== undefined) say(`the VM and its containers can reach ${describeNetwork(opt.network)}${/none|sink/.test(opt.network) ? "" : `. ${nameserver.ip} looks up names (--dns)`}`);
  if (opt.mock && opt.network !== "sink") say(`hosts in ${opt.mock} are answered by tinydock. See them with tinydock sink`);
  if (!opt["no-docker"] && (!disk || disk.overlay)) say(disk ? "changes to images, containers and volumes are lost when tinydock stops"
    : `images, containers and volumes are in memory, with room for about ${Math.round(mem * 0.49)} MiB, and lost when tinydock stops. Keep them with --disk FILE`);
  if (command) return runCommand();
  if (entry.sandbox && detached) say(`this environment forbids Unix sockets. If the next command does not find ${entry.name}, do everything in one: ${ALL_IN_ONE}`);
  if (dockerHost) {
    say(`in another terminal: ${setting("DOCKER_HOST", dockerHost)}`);
    if (!opt.web && !onPath("docker")) say("there is no docker command on this computer. Testcontainers does not need one; else see " + DOCKER_HELP);
  }
  if (opt.shell) return runShell();
  if (detached) {
    say(`it runs in the background. Stop it with tinydock stop${entry.name === "tinydock" ? "" : " " + entry.name}`);
    return detachedReady(dockerHost ? setting("DOCKER_HOST", dockerHost) : "");
  }
  say(`a shell in the VM: tinydock exec${entry.name === "tinydock" ? "" : ` --vm ${entry.name}`}. Ctrl-C here stops the VM`);
}

async function runCommand() {
  const env = { ...process.env, NODE_USE_ENV_PROXY: undefined };
  if (dockerHost) dockerEnv(env, dockerHost);
  running = runSuite(command, undefined, env, interrupted.promise);
  let code;
  try { code = await running; } catch (error) {
    if (shuttingDown) return;
    say(error.code === "ENOENT" ? `cannot run ${command[0]}: there is no such command on this computer` : `cannot run ${command[0]}: ${error.message}`);
    code = 127;
  }
  if (!shuttingDown) await shutdown(code);
}

async function runShell() {
  let code = 1;
  try {
    session = await openSession(vm, relay, vm.info.ip);
    terminal.raw = !!(process.stdin.isTTY && process.stdout.isTTY);
    if (terminal.raw) say("this is a shell in the VM. Leave it with exit or Ctrl-D, which stops the VM");
    code = await runSession(session, { input: process.stdin, cwd: guestFolder(shareDir, process.cwd()) });
  } catch (error) {
    if (shuttingDown) return;
    say(`cannot open a shell: ${describeError(error)}`);
  }
  terminal.raw = false;
  await shutdown(code);
}
