// tinydock cluster: several VMs behind one Docker API.
import { dashboard } from "../web/open.mjs";
import { moreOf, rememberMachine } from "../machines.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detach, detached, detachedReady, onAbandoned, STOP_SIGNALS } from "../detach.mjs";
import { commandProblem, didYouMean, mebibytes, parse, say, setting, splitCommand, usageError as wrongUsage } from "../cli.mjs";
import { checkName, choose, register, request, running as runningVMs } from "../registry.mjs";
import { openWarning } from "../api-guard.mjs";
import { apiPort } from "../autoforward.mjs";
import { checkEmulator, distOptions, jitFlag, localDist, MAX_GUEST_MEM, resolveBochs, resolveDist } from "../dist.mjs";
import { describeError } from "../proxy-env.mjs";
import { checkConfig, dockerEnv, runSuite } from "../snapshot/tests.mjs";
import { peerNetwork } from "./ipv6.mjs";
import { isPrepared, MAX_NODES, readySnapshot, startCluster } from "./cluster.mjs";
import { describeNetwork, networkRules } from "../relay.mjs";
import { readMocks } from "../mock.mjs";

const HELP = `usage: tinydock cluster [options] [-- COMMAND [ARG ...]]
       tinydock cluster ls | add | start N | stop N | pull IMAGE ...   for a cluster that is running

Several VMs that act as one Docker. Each VM uses one CPU core, so containers that
are busy at the same time run faster. Experimental.

  --type TYPE           docker (default): one Docker for all VMs. k3s: Kubernetes too, for kubectl and
                        helm on this computer. Its first start takes several minutes.
  --nodes N             number of VMs, up to 8 (default 2, or the number of disks in DIR). VM 1 is
                        the manager and the others are workers. k3s can also run on one VM.
  --mem SIZE            RAM for each VM such as 2g (default 1536m with --disk, else 3g; 3g for k3s)
  --disk DIR            keep Docker's data in DIR, one disk image per VM. Without it, the
                        data lives in RAM and is lost at exit.
  --disk-size SIZE      size of each new disk image (default 20G)
  --reboot              with --disk: boot the VMs, instead of going on where the cluster stopped.
                        For k3s this takes minutes
  --from DIR            start a copy of the cluster that sleeps in DIR, with its running containers.
                        Changes stay in RAM and are lost at exit. DIR is not changed. Several copies
                        can run at the same time, each with an address of its own for the
                        published ports: --bind 127.0.0.2, 127.0.0.3, ... (on Linux)
  --prepare             make the snapshot from which a new cluster starts in seconds, and exit. Without it,
                        the first start does that. For the same --type, --nodes and --mem
  --dry-run             with --prepare: only tell whether it is there. Exit code 0: yes, 1: no
  --share DIR           host directory to show in every VM at /mnt/host. Containers can mount
                        paths inside it as usual, such as ./config in a compose file
  --ipv6-peers LIST     private IPv6 between VMs: ping, or ping plus ports such as tcp/179,udp/5000
  --network LIST        what the VMs and their containers can reach, such as none or
                        192.168.1.0/24,*.example.com:443, or sink (see tinydock --help)
  --mock FILE           web addresses that tinydock answers itself (see tinydock mock --help)
  --no-jit              less memory, but long work takes several times as long (see tinydock --help)
  --port PORT           host port for the Docker API (default 2375, 0 for any free one)
  --ingress-port PORT   for k3s: port of the web addresses of Ingresses (default 8080, 0 for any free one)
  --bind ADDR           host address for the Docker API and forwarded ports (default 127.0.0.1)
  --dist DIR            VM image directory
  --web                 open a dashboard and the VMs' consoles on a local browser URL
  --app                 the same, in a browser window of its own
  -v, --verbose         log which VM each container gets, and port forwarding
  -d, --detach          run in the background: returns when the cluster is ready
  --name NAME           a name for tinydock list, exec and stop (default cluster)
  -h, --help

Ctrl-C stops the cluster. With -- COMMAND, tinydock runs it on this computer with DOCKER_HOST set,
then stops the cluster and exits with its result. For example, to start an app once and keep it:
  tinydock cluster --disk ./my-app -- docker compose up -d --wait
  tinydock cluster --from ./my-app

While it runs, in another terminal:
  tinydock cluster ls        show its VMs
  tinydock cluster add       add a VM (takes about half a minute). New containers can use it.
  tinydock cluster stop N    shut down VM N and its containers. With --disk its data is kept,
                             otherwise it is lost. VM 1 runs as long as the cluster.
  tinydock cluster start N   start VM N again
  tinydock cluster pull IMAGE ...   for k3s: get images on all VMs, before pods need them
With several clusters, they need --vm NAME (see tinydock list).
  tinydock exec --vm cluster/2   a shell in VM 2`;

const COMMANDS = ["ls", "add", "start", "stop", "pull"];
const usageError = message => wrongUsage(message, "cluster");

// Commands for a cluster that runs in another terminal.
async function control([command, ...args]) {
  const { values, positionals } = parse({ command: "cluster", args, allowPositionals: true, help: HELP, options: { vm: { type: "string" } } });
  const one = ["start", "stop"].includes(command), pull = command === "pull";
  if (pull ? !positionals.length : positionals.length !== (one ? 1 : 0) || (one && !/^[1-8]$/.test(positionals[0]))) usageError(pull ? "pull needs the name of an image, such as redis:7-alpine" : one ? `${command} needs the number of one VM, from 1 to 8` : `${command} takes no arguments`);
  try {
    const { entry } = choose((await runningVMs()).filter(entry => entry.type !== "vm" && entry.type !== "unknown"), values.vm);
    if (command === "ls") {
      if (!entry.vms.length) say(`${entry.name} is starting`);
      for (const [i, { state }] of entry.vms.entries()) console.log(`VM ${i + 1}  ${state === "ready" ? "running" : state}`);
      return;
    }
    if (pull) say(`getting ${positionals.join(", ")} on all VMs`);
    else if (command !== "stop") say("starting the VM, which takes about half a minute");
    say((await request(entry, `/vm-${command}${one ? `?vm=${positionals[0]}` : pull ? `?images=${encodeURIComponent(positionals.join(" "))}` : ""}`, { method: "POST" })).message);
  } catch (error) {
    say(error.message.replace("no VM is running. Start one with tinydock", "no cluster is running. Start one with tinydock cluster"));
    process.exit(1);
  }
}

// The snapshot of a new cluster, without starting one for use.
async function prepare(size, { dist: explicit, "dry-run": ask, verbose }) {
  const options = { ...distOptions(), explicit, say };
  if (ask) {
    const dist = localDist(options), done = fs.existsSync(path.join(dist, "tinydock.cfg")) && isPrepared({ ...size, dist });
    say(done ? "it is prepared, and starts in seconds" : `it is not prepared. The first start does that, which takes ${size.type === "k3s" ? "several minutes" : "about a minute"}`);
    process.exit(done ? 0 : 1);
  }
  const started = performance.now(), log = verbose ? say : message => { if (PROGRESS.test(message)) say(message); };
  try {
    checkEmulator();
    const dist = await resolveDist(options);
    await resolveBochs({ say });
    const was = isPrepared({ ...size, dist });
    if (!was) await readySnapshot({ ...size, dist, log });
    say(was ? "it was prepared before" : `prepared in ${Math.round((performance.now() - started) / 1000)} s`);
  } catch (error) {
    say(`cannot prepare the cluster: ${describeError(error)}`);
    process.exit(1);
  }
  process.exit(0);
}

// What everybody sees of a start. --verbose shows the rest.
const PROGRESS = /^(Step|Preparing|Booting|Joining|Starting|Waiting|VM \d )/;

export async function main(argv) {
  const { args, command } = splitCommand(argv, "cluster");
  if (COMMANDS.includes(args[0])) return control(args);
  if (args[0] && !args[0].startsWith("-")) usageError(`unknown command ${args[0]}${didYouMean(args[0], COMMANDS)}`);
  const { values: opt } = parse({ command: "cluster", args, help: HELP, options: {
    name: { type: "string" }, detach: { type: "boolean", short: "d" }, type: { type: "string" }, nodes: { type: "string" }, mem: { type: "string" },
    disk: { type: "string" }, "disk-size": { type: "string" }, from: { type: "string" }, network: { type: "string" }, mock: { type: "string" }, share: { type: "string" }, reboot: { type: "boolean" },
    "ipv6-peers": { type: "string" }, "ingress-port": { type: "string" }, port: { type: "string" }, bind: { type: "string", default: "127.0.0.1" },
    prepare: { type: "boolean" }, "dry-run": { type: "boolean" },
    dist: { type: "string", default: process.env.TINYDOCK_DIST }, jit: { type: "boolean" }, "no-jit": { type: "boolean" }, web: { type: "boolean" }, app: { type: "boolean" }, verbose: { type: "boolean", short: "v" },
  } });
  let ipv6;
  try { ipv6 = peerNetwork(opt["ipv6-peers"], MAX_NODES); }
  catch (error) { usageError(`--ipv6-peers: ${error.message}`); }
  if (ipv6 && opt.prepare) usageError("--ipv6-peers applies when starting a cluster, not during --prepare");
  opt.jit = jitFlag(opt);
  if (opt.name !== undefined) try { checkName(opt.name); } catch (error) { usageError(error.message); }
  const number = (name, min, max) => {
    if (opt[name] === undefined) return undefined;
    const value = Number(opt[name]);
    if (!/^\d+$/.test(opt[name]) || value < min || value > max) usageError(`--${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const type = opt.type && { docker: "swarm", k3s: "k3s", k8s: "k3s", kubernetes: "k3s" }[opt.type];
  if (opt.type && !type) usageError("--type must be docker or k3s");
  const nodes = number("nodes", type === "k3s" ? 1 : 2, MAX_NODES), mem = opt.mem && mebibytes(opt.mem), givenPort = number("port", 0, 65535), ingressPort = number("ingress-port", 0, 65535);
  if (mem !== undefined && !(mem >= 256 && mem <= MAX_GUEST_MEM)) usageError(`--mem must be from 256 MiB to ${MAX_GUEST_MEM} MiB, such as 2048 or 3g`);
  if (opt["disk-size"] && !opt.disk) usageError("--disk-size requires --disk");
  if (opt.reboot && !opt.disk) usageError("--reboot requires --disk");
  // A copy goes on where the original stopped, so these are the same.
  const fixed = opt.from !== undefined && ["disk", "nodes", "mem", "share"].find(name => opt[name] !== undefined);
  if (fixed) usageError(`--${fixed} cannot be used with --from`);
  if (opt.mock !== undefined) {
    opt.network ??= "sink";
    opt.mock = path.resolve(opt.mock);
    try { readMocks(opt.mock, { some: opt.network !== "sink" }); } catch (error) { usageError(`--mock: ${error.message}`); }
  }
  try { networkRules(opt.network); } catch (error) { usageError(`--network: ${error.message}`); }
  const folder = name => opt[name] && path.resolve(opt[name].replace(/^~(?=$|[\\/])/, () => os.homedir()));
  const disk = folder("disk"), shareDir = folder("share"), from = folder("from");
  if (disk && fs.existsSync(disk) && !fs.statSync(disk).isDirectory()) usageError(`--disk needs a directory, and ${disk} is a file`);
  if (shareDir && !fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory()) usageError(`--share: ${shareDir} is not a directory`);
  if (opt["dry-run"] && !opt.prepare) usageError("--dry-run requires --prepare");
  if (opt.prepare) {
    const other = ["disk", "from", "detach"].find(name => opt[name]);
    if (other || command) usageError(`--prepare cannot be used with ${other ? `--${other}` : "-- COMMAND"}`);
    return prepare({ type, nodes, mem }, opt);
  }
  const bind = opt.bind, { port, usual, problem, note } = await apiPort({ given: givenPort, bind, command });
  if (problem) { say(problem); process.exit(1); }
  if (note) say(note);

  if (openWarning(bind)) say(openWarning(bind));

  if (command) {
    try { checkConfig(process.env); } catch (error) {
      say(error.message);
      process.exit(1);
    }
  }

  const missing = command && commandProblem(command);
  if (missing) { say(missing); process.exit(127); }
  if (opt.detach && command) usageError("--detach cannot be used with -- COMMAND");
  if (opt.detach && !detached) process.exit(await detach(process.argv.slice(2), opt.name ?? `cluster-port-${port}`));

  let startWeb, Copies;
  if (opt.web || opt.app) {
    try { ({ startWeb } = await import("../web/server.mjs")); ({ Copies } = await import("../snapshot/copies.mjs")); } catch (error) {
      say(`cannot load --web. Install with npm install --include=optional. ${error.message}`);
      process.exit(1);
    }
  }
  const page = dashboard(() => cluster.control.dashboard(async ({ vms, mem }) => {
    ({ startWeb } = await import("../web/server.mjs"));
    ({ Copies } = await import("../snapshot/copies.mjs"));
    return makeWeb({ vms, mem });
  }));
  const makeWeb = ({ vms, mem }) => startWeb({ vms, mem, name: entry.name, docker: true, shutdown: stop, copies: new Copies({ jit: opt.jit, get network() { return cluster ? cluster.control.network : opt.network; } }) });
  async function openWeb(options) {
    const web = await makeWeb(options);
    say(`Dashboard (keep this URL private): ${web.url}`);
    if (opt.app) {
      const { openWindow } = await import("../web/window.mjs");
      openWindow(web.url, say).catch(error => say(`Cannot open window: ${error.message}. Open the URL manually.`));
    }
    return web;
  }

  const started = performance.now(), since = Date.now();
  let cluster, entry, running, stopping = false;
  const interrupted = Promise.withResolvers(); // ends the command
  let remember = () => {};
  // Without a cluster, there is nothing to shut down cleanly. But one that wakes up has its
  // state only in memory, and can go to sleep again as soon as it is awake.
  let waking = false, asked = false;
  function stopEarly(now) {
    if (!waking || asked || now) { entry?.close(); process.exit(130); }
    asked = true;
    say("the cluster is waking up. It goes to sleep again right after that. Once more stops it at once, and it has to boot next time");
  }
  async function stop(code) {
    if (stopping) return;
    stopping = true;
    interrupted.resolve(new Error("tinydock is shutting down"));
    await running?.catch(() => {});
    say("shutting down...");
    try { await cluster?.close(); } catch (error) {
      say(error.message);
      code = 1;
    }
    entry?.close();
    process.exit(code);
  }
  for (const name of STOP_SIGNALS) process.on(name, () => {
    if (!cluster) return stopEarly();
    // The command did not finish.
    stop(command ? 130 : 0);
  });
  const waiting = setInterval(() => say(`still starting, after ${Math.round((Date.now() - since) / 60000)} min`), 60000);
  onAbandoned(() => { if (cluster) stop(130); else stopEarly(); });
  const act = action => async ({ vm }) => {
    if (!cluster) throw new Error("the cluster is still starting");
    return { message: await cluster.control[action](Number(vm)) };
  };
  try {
    entry = await register({ base: "cluster", name: opt.name,
      info: () => ({ type: cluster?.type ?? type ?? "cluster", started: since, dockerHost: cluster?.dockerHost, kubeconfig: cluster?.kubeconfig, shareDir: cluster ? cluster.control.shareDir : shareDir, disk: disk ?? from, network: cluster ? cluster.control.network : opt.network, mock: cluster?.control.mock, clockOffset: cluster?.control.clockOffset, busyPorts: cluster?.control.busyPorts,
        vms: cluster?.control.list().map(({ state }) => ({ state: state === "running" ? "ready" : state, mem: cluster.mem })) ?? [] }),
      capture: (...args) => {
        if (!cluster) throw new Error("the cluster is still starting");
        return cluster.control.capture(...args);
      },
      session: number => {
        if (!cluster) throw new Error("the cluster is still starting");
        return cluster.control.session(number);
      }, actions: { ...Object.fromEntries(["sink", "mock", "record", "network"].map(action => [action, options => {
        if (!cluster) throw new Error("the cluster is still starting");
        return cluster.control.traffic(action, options);
      }])), ...Object.fromEntries(["checkpoint", "checkpoints", "reset", "diff", "clock", "share", "pause", "resume"].map(action => [action, async options => {
        if (!cluster) throw new Error("the cluster is still starting");
        const answer = await cluster.control[action](action === "checkpoint" ? { ...options, compare: true } : options);
        if (action === "share") remember();
        return answer;
      }])), "vm-add": act("add"), "vm-start": act("start"), "vm-stop": act("stop"), "vm-pull": async ({ images }) => {
        if (!cluster) throw new Error("the cluster is still starting");
        await cluster.control.pull(images.split(" "));
        return { message: "done, on all VMs that run" };
      }, names: () => cluster?.control.kubernetes?.names(), web: () => {
          if (!cluster) throw new Error("the cluster is still starting");
          return page.open();
        },
        stop: async ({ power }) => { if (power === "cut") cluster?.control.cutPower(); setTimeout(() => { if (cluster) stop(command ? 130 : 0); else stopEarly(power === "cut"); }, 50); } } });
    checkEmulator();
    const dist = await resolveDist({ ...distOptions(), explicit: opt.dist, say, log: opt.verbose ? say : () => {} });
    const bochsDir = await resolveBochs({ say, log: opt.verbose ? say : () => {} });
    cluster = await startCluster({ ipv6, dist, bochsDir, type, nodes, mem, disk, diskSize: opt["disk-size"], from, shareDir, network: opt.network, mock: opt.mock, jit: opt.jit, reboot: opt.reboot, bind, port, ingressPort, openWeb: startWeb && openWeb, onWake() { waking = true; },
      log: opt.verbose ? say : message => { if (PROGRESS.test(message)) say(message); }, warn: say });
  } catch (error) {
    entry?.close();
    say(`cannot start the cluster: ${describeError(error)}`);
    if (error.log) say(opt.verbose ? error.log : "With --verbose, it also shows the last messages of Kubernetes");
    process.exit(1);
  }
  clearInterval(waiting);
  if (asked) return stop(130);
  remember = () => { if (disk) rememberMachine({ type: cluster.type === "k3s" ? "k3s" : "docker", name: entry.name, disk, nodes: cluster.nodes, mem: cluster.mem, share: cluster.control.shareDir, network: opt.network, ipv6Peers: opt["ipv6-peers"], port: usual, bind, jit: opt.jit, more: moreOf(opt) }); };
  remember();
  say(`ready in ${((performance.now() - started) / 1000).toFixed(1)}s: ${cluster.nodes} VM${cluster.nodes === 1 ? "" : "s"} with ${cluster.mem} MiB each, data ${disk ? `in ${disk}` : from ? `from ${from}, changes in RAM` : "in RAM"}`);
  say(setting("DOCKER_HOST", cluster.dockerHost));
  if (cluster.kubeconfig) {
    say(setting("KUBECONFIG", cluster.kubeconfig));
    say(`Ingress: http://NAME.localhost:${cluster.ingressPort}/`);
  }
  if (opt.network !== undefined) say(`${ipv6 ? "outside the cluster, " : ""}the VMs and their containers can reach ${describeNetwork(opt.network)}`);
  if (ipv6) say(`private IPv6 peers on fd42:7464:6f63:1::/64 (${opt["ipv6-peers"]}), independent of internet rules`);
  if (opt.mock && opt.network !== "sink") say(`hosts in ${opt.mock} are answered by tinydock. See them with tinydock sink`);
  if (detached) {
    say(`it runs in the background. Stop it with tinydock stop ${entry.name}`);
    detachedReady([setting("DOCKER_HOST", cluster.dockerHost), cluster.kubeconfig && setting("KUBECONFIG", cluster.kubeconfig)].filter(Boolean).join("\n"));
  }
  if (command) {
    const env = { ...process.env, ...(cluster.kubeconfig && { KUBECONFIG: cluster.kubeconfig }) };
    dockerEnv(env, cluster.dockerHost);
    running = runSuite(command, undefined, env, interrupted.promise);
    running.then(code => {
      if (stopping) return;
      if (code) say(`the command failed (exit code ${code})`);
      return stop(code);
    }, error => {
      if (stopping) return;
      say(`cannot run the command: ${error.message}`);
      return stop(1);
    });
  }
  const failure = await cluster.failed;
  if (!stopping) {
    say(failure?.message ?? "the cluster stopped");
    await stop(1);
  }
}
