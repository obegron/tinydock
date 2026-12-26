// tinydock cluster: several VMs behind one Docker API.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { openWarning } from "../api-guard.mjs";
import { hostPortProblem } from "../autoforward.mjs";
import { checkEmulator, distOptions, MAX_GUEST_MEM, resolveBochs, resolveDist } from "../dist.mjs";
import { describeError } from "../proxy-env.mjs";
import { checkConfig, dockerEnv, runSuite } from "../snapshot/tests.mjs";
import { MAX_NODES, startCluster } from "./cluster.mjs";
import { networkRules } from "../relay.mjs";

const HELP = `usage: tinydock cluster [options] [-- COMMAND [ARG ...]]
       tinydock cluster ls | add | start N | stop N   for a cluster that is running

Several VMs that act as one Docker. Each VM uses one CPU core, so containers that
are busy at the same time run faster. Experimental.

  --type TYPE           swarm (default): one Docker for all VMs. k3s: Kubernetes too, for kubectl and
                        helm on this computer. Its first start takes several minutes.
  --nodes N             number of VMs, up to 8 (default 2, or the number of disks in DIR). VM 1 is
                        the manager and the others are workers. k3s can also run on one VM.
  --mem MIB             RAM for each VM (default 1536 with --disk, else 3072; 3072 for k3s)
  --disk DIR            keep Docker's data in DIR, one disk image per VM. Without it, the
                        data lives in RAM and is lost at exit.
  --disk-size SIZE      size of each new disk image (default 20G)
  --reboot              with --disk: boot the VMs, instead of going on where the cluster stopped.
                        For k3s this takes minutes
  --from DIR            start a copy of the cluster that sleeps in DIR, with its running containers.
                        Changes stay in RAM and are lost at exit. DIR is not changed. Several copies
                        can run at the same time, each with an address of its own for the
                        published ports: --docker-host 127.0.0.2, 127.0.0.3, ... (on Linux)
  --share DIR           host directory to show in every VM at /mnt/host. Containers can mount
                        paths inside it as usual, such as ./config in a compose file
  --network LIST        what the VMs and their containers can reach, such as none or
                        public,192.168.1.0/24,*.example.com:443 (see tinydock --help)
  --jit                 faster long work, for more memory (see tinydock --help). On by default for k3s
  --docker-port PORT    host port for the Docker API (default 2375)
  --docker-host ADDR    host address for the Docker API and forwarded ports (default 127.0.0.1)
  --dist DIR            VM image directory
  --web                 open a dashboard and the VMs' consoles on a local browser URL
  --app                 the same, in a browser window of its own
  -v, --verbose         log which VM each container gets, and port forwarding
  -h, --help

Ctrl-C stops the cluster. With -- COMMAND, tinydock runs it on this computer with DOCKER_HOST set,
then stops the cluster and exits with its result. For example, to start an app once and keep it:
  tinydock cluster --disk ./my-app --jit -- docker compose up -d --wait
  tinydock cluster --from ./my-app --jit

While it runs, in another terminal:
  tinydock cluster ls        show its VMs
  tinydock cluster add       add a VM (takes about half a minute). New containers can use it.
  tinydock cluster stop N    shut down VM N and its containers. With --disk its data is kept,
                             otherwise it is lost. VM 1 runs as long as the cluster.
  tinydock cluster start N   start VM N again
They use DOCKER_HOST, or --docker-port and --docker-host.`;

const say = message => console.error("[tinydock] " + message);
function usageError(message) {
  console.error(`tinydock cluster: ${message}\nRun tinydock cluster --help for the options.`);
  process.exit(2);
}

// Commands for a cluster that runs in another terminal.
async function control([command, ...args]) {
  let opt, positionals;
  try {
    ({ values: opt, positionals } = parseArgs({ args, allowPositionals: true, options: {
      "docker-port": { type: "string" }, "docker-host": { type: "string" } } }));
  } catch (error) { usageError(error.message.split(/\. |\n/)[0]); }
  const one = ["start", "stop"].includes(command);
  if (positionals.length !== (one ? 1 : 0) || (one && !/^[1-8]$/.test(positionals[0]))) usageError(one ? `${command} needs the number of one VM, from 1 to 8` : `${command} takes no arguments`);
  const from = /^(?:tcp|http):\/\/(\[[^\]]+\]|[^:/]+):(\d+)\/?$/.exec(process.env.DOCKER_HOST ?? "");
  const host = opt["docker-host"] ?? from?.[1].replace(/^\[|\]$/g, "") ?? "127.0.0.1", port = opt["docker-port"] ?? from?.[2] ?? "2375";
  if (command === "add" || command === "start") say("starting the VM, which takes about half a minute");
  const { status, text } = await new Promise((resolve, reject) => {
    http.request({ host, port, method: command === "ls" ? "GET" : "POST", headers: { "X-Tinydock": "1" },
      path: "/tinydock/vms" + (one ? `/${positionals[0]}/${command}` : "") }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", data => { text += data; }).on("end", () => resolve({ status: res.statusCode, text })).on("error", reject);
    }).on("error", reject).end();
  }).catch(error => ({ text: error.message }));
  let answer;
  try { answer = JSON.parse(text); } catch {}
  if (status !== 200 || (command === "ls" && !Array.isArray(answer))) {
    say(status && status !== 404 ? answer?.message ?? text : `no cluster found at ${host}:${port}${status ? "" : ` (${text})`}. Set DOCKER_HOST or --docker-port.`);
    process.exit(1);
  }
  if (command === "ls") for (const { vm, state } of answer) console.log(`VM ${vm}  ${state}`);
  else say(answer.message);
}

export async function main(args) {
  const separator = args.indexOf("--"), command = separator === -1 ? undefined : args.slice(separator + 1);
  if (command) {
    if (!command.length) usageError("-- needs a command");
    args = args.slice(0, separator);
  }
  if (["ls", "add", "start", "stop"].includes(args[0])) return control(args);
  let opt;
  try {
    ({ values: opt } = parseArgs({ args, options: {
      type: { type: "string" }, nodes: { type: "string" }, mem: { type: "string" },
      disk: { type: "string" }, "disk-size": { type: "string" }, from: { type: "string" }, network: { type: "string" }, share: { type: "string" }, reboot: { type: "boolean" },
      "docker-port": { type: "string", default: "2375" }, "docker-host": { type: "string", default: "127.0.0.1" },
      dist: { type: "string" }, jit: { type: "boolean" }, web: { type: "boolean" }, app: { type: "boolean" }, verbose: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
    } }));
  } catch (error) { usageError(error.message.split(/\. |\n/)[0]); }
  if (opt.help) return console.log(HELP);
  const number = (name, min, max) => {
    if (opt[name] === undefined) return undefined;
    const value = Number(opt[name]);
    if (!/^\d+$/.test(opt[name]) || value < min || value > max) usageError(`--${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const type = opt.type && { swarm: "swarm", docker: "swarm", k3s: "k3s", k8s: "k3s", kubernetes: "k3s" }[opt.type];
  if (opt.type && !type) usageError("--type must be swarm or k3s");
  const nodes = number("nodes", type === "k3s" ? 1 : 2, MAX_NODES), mem = number("mem", 256, MAX_GUEST_MEM), port = number("docker-port", 1, 65535);
  if (opt["disk-size"] && !opt.disk) usageError("--disk-size requires --disk");
  if (opt.reboot && !opt.disk) usageError("--reboot requires --disk");
  // A copy goes on where the original stopped, so these are the same.
  const fixed = opt.from !== undefined && ["disk", "nodes", "mem", "share"].find(name => opt[name] !== undefined);
  if (fixed) usageError(`--${fixed} cannot be used with --from`);
  try { networkRules(opt.network); } catch (error) { usageError(`--network: ${error.message}`); }
  const folder = name => opt[name] && path.resolve(opt[name].replace(/^~(?=$|[\\/])/, () => os.homedir()));
  const disk = folder("disk"), shareDir = folder("share"), from = folder("from");
  if (disk && fs.existsSync(disk) && !fs.statSync(disk).isDirectory()) usageError(`--disk needs a directory, and ${disk} is a file`);
  if (shareDir && !fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory()) usageError(`--share: ${shareDir} is not a directory`);
  const bind = opt["docker-host"], problem = await hostPortProblem(port, "tcp", bind);
  if (problem) {
    say(problem === "EADDRINUSE" ? `port ${port} is in use, perhaps by another tinydock or Docker. Choose another with --docker-port.`
      : `cannot listen on ${bind}:${port}: ${problem}. Check --docker-host and --docker-port.`);
    process.exit(1);
  }

  if (openWarning(bind)) say(openWarning(bind));

  if (command) {
    try { checkConfig(process.env); } catch (error) {
      say(error.message);
      process.exit(1);
    }
  }

  let startWeb;
  if (opt.web || opt.app) {
    try { ({ startWeb } = await import("../web/server.mjs")); } catch (error) {
      say(`cannot load --web. Install with npm install --include=optional. ${error.message}`);
      process.exit(1);
    }
  }
  async function openWeb({ vms, mem }) {
    const web = await startWeb({ vms, mem, docker: true, shutdown: stop });
    say(`Dashboard (keep this URL private): ${web.url}`);
    if (opt.app) {
      const { openWindow } = await import("../web/window.mjs");
      openWindow(web.url, say).catch(error => say(`Cannot open window: ${error.message}. Open the URL manually.`));
    }
    return web;
  }

  const started = performance.now();
  let cluster, running, stopping = false;
  const interrupted = Promise.withResolvers(); // ends the command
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
    process.exit(code);
  }
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => {
    // Before Docker runs there is nothing to shut down cleanly.
    if (!cluster) process.exit(130);
    // The command did not finish.
    stop(command ? 130 : 0);
  });
  try {
    checkEmulator();
    const dist = await resolveDist({ ...distOptions(), explicit: opt.dist, say, log: opt.verbose ? say : () => {} });
    const bochsDir = await resolveBochs({ say, log: opt.verbose ? say : () => {} });
    cluster = await startCluster({ dist, bochsDir, type, nodes, mem, disk, diskSize: opt["disk-size"], from, shareDir, network: opt.network, jit: opt.jit, reboot: opt.reboot, bind, port, openWeb: startWeb && openWeb,
      log: opt.verbose ? say : message => { if (/^(Preparing|Booting|Joining|Starting Kubernetes|VM \d )/.test(message)) say(message); }, warn: say });
  } catch (error) {
    say(`cannot start the cluster: ${describeError(error)}`);
    if (error.log && opt.verbose) say(error.log);
    process.exit(1);
  }
  say(`ready in ${((performance.now() - started) / 1000).toFixed(1)}s: ${cluster.nodes} VM${cluster.nodes === 1 ? "" : "s"} with ${cluster.mem} MiB each, data ${disk ? `in ${disk}` : from ? `from ${from}, changes in RAM` : "in RAM"}`);
  say(process.platform === "win32" ? `set DOCKER_HOST=${cluster.dockerHost}   (PowerShell: $env:DOCKER_HOST="${cluster.dockerHost}")`
    : `export DOCKER_HOST=${cluster.dockerHost}`);
  if (cluster.kubeconfig) {
    say(process.platform === "win32" ? `set KUBECONFIG=${cluster.kubeconfig}   (PowerShell: $env:KUBECONFIG="${cluster.kubeconfig}")`
      : `export KUBECONFIG=${cluster.kubeconfig}`);
    say(`Ingress: http://NAME.localhost:${cluster.ingressPort}/`);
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
