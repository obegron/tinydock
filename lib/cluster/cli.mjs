// tinydock cluster: several VMs behind one Docker API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { hostPortProblem } from "../autoforward.mjs";
import { checkEmulator, distOptions, MAX_GUEST_MEM, resolveBochs, resolveDist } from "../dist.mjs";
import { describeError } from "../proxy-env.mjs";
import { startCluster } from "./cluster.mjs";

const HELP = `usage: tinydock cluster [options]

Several VMs that act as one Docker. Each VM uses one CPU core, so containers that
are busy at the same time run faster. Experimental.

  --nodes N             number of VMs, from 2 to 8 (default 2, or the number of disks in DIR)
  --mem MIB             RAM for each VM (default 1536 with --disk, else 3072)
  --disk DIR            keep Docker's data in DIR, one disk image per VM. Without it, the
                        data lives in RAM and is lost at exit.
  --disk-size SIZE      size of each new disk image (default 20G)
  --share DIR           host directory to show in every VM at /mnt/host. Containers can mount
                        paths inside it as usual, such as ./config in a compose file
  --jit                 faster long work, for more memory (see tinydock --help)
  --docker-port PORT    host port for the Docker API (default 2375)
  --docker-host ADDR    host address for the Docker API and forwarded ports (default 127.0.0.1)
  --dist DIR            VM image directory
  --web                 open a dashboard and the VMs' consoles on a local browser URL
  --app                 the same, in a browser window of its own
  -v, --verbose         log which VM each container gets, and port forwarding
  -h, --help

Ctrl-C stops the cluster.`;

const say = message => console.error("[tinydock] " + message);
function usageError(message) {
  console.error(`tinydock cluster: ${message}\nRun tinydock cluster --help for the options.`);
  process.exit(2);
}

export async function main(args) {
  let opt;
  try {
    ({ values: opt } = parseArgs({ args, options: {
      nodes: { type: "string" }, mem: { type: "string" },
      disk: { type: "string" }, "disk-size": { type: "string" }, share: { type: "string" },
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
  const nodes = number("nodes", 2, 8), mem = number("mem", 256, MAX_GUEST_MEM), port = number("docker-port", 1, 65535);
  if (opt["disk-size"] && !opt.disk) usageError("--disk-size requires --disk");
  const folder = name => opt[name] && path.resolve(opt[name].replace(/^~(?=$|[\\/])/, () => os.homedir()));
  const disk = folder("disk"), shareDir = folder("share");
  if (disk && fs.existsSync(disk) && !fs.statSync(disk).isDirectory()) usageError(`--disk needs a directory, and ${disk} is a file`);
  if (shareDir && !fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory()) usageError(`--share: ${shareDir} is not a directory`);
  const bind = opt["docker-host"], problem = await hostPortProblem(port, "tcp", bind);
  if (problem) {
    say(problem === "EADDRINUSE" ? `port ${port} is in use, perhaps by another tinydock or Docker. Choose another with --docker-port.`
      : `cannot listen on ${bind}:${port}: ${problem}. Check --docker-host and --docker-port.`);
    process.exit(1);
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
  let cluster, stopping = false;
  async function stop(code) {
    if (stopping) return;
    stopping = true;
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
    stop(0);
  });
  try {
    checkEmulator();
    const dist = await resolveDist({ ...distOptions(), explicit: opt.dist, say, log: opt.verbose ? say : () => {} });
    const bochsDir = await resolveBochs({ say, log: opt.verbose ? say : () => {} });
    cluster = await startCluster({ dist, bochsDir, nodes, mem, disk, diskSize: opt["disk-size"], shareDir, jit: opt.jit, bind, port, openWeb: startWeb && openWeb,
      log: opt.verbose ? say : message => { if (/^(Preparing|Booting|Joining)/.test(message)) say(message); }, warn: say });
  } catch (error) {
    say(`cannot start the cluster: ${describeError(error)}`);
    process.exit(1);
  }
  say(`ready in ${((performance.now() - started) / 1000).toFixed(1)}s: ${cluster.nodes} VMs with ${cluster.mem} MiB each, data ${disk ? `in ${disk}` : "in RAM"}`);
  say(process.platform === "win32" ? `set DOCKER_HOST=${cluster.dockerHost}   (PowerShell: $env:DOCKER_HOST="${cluster.dockerHost}")`
    : `export DOCKER_HOST=${cluster.dockerHost}`);
  const failure = await cluster.failed;
  if (!stopping) {
    say(failure?.message ?? "the cluster stopped");
    await stop(1);
  }
}
