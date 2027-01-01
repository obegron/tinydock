// tinydock list and exec, for VMs that run in another terminal.
import path from "node:path";
import fs from "node:fs";
import { commandLine, runSession } from "./exec.mjs";
import { guestFolder } from "./host-paths.mjs";
import { choose, request, running } from "./registry.mjs";
import { parse, say, setting, usageError } from "./cli.mjs";
import { dockerEnv, runSuite } from "./snapshot/tests.mjs";
import { slowScript, wrongSlow } from "./slow.mjs";
import { lineText, wrongLine } from "./link-line.mjs";
import { randomUUID } from "node:crypto";
import { parseClock } from "./clock.mjs";
import { describeGrowth, growth, watchScript } from "./growth.mjs";
import { describe, facts, netLines, netScript, netText, REPORT, traceCall, traceFailed, traceLater, traceNoise, traceScript, watchedLines } from "./inspect.mjs";
import { captureScript, decoder, packetFilter, packetJson, packetText, payloadText, pcapHeader, pcapReader, pcapRecord } from "./capture.mjs";
import { diffText } from "./diff.mjs";
import { mocksText } from "./mock.mjs";
import { describeNetwork } from "./relay.mjs";
import { mockFile } from "./record.mjs";
import { sinkHosts, sinkJson, sinkText, sinkTo } from "./sink.mjs";
import { machines } from "./machines.mjs";
import { Guest, Why, whyText } from "./why.mjs";
import { check, parseTargets, probesOf, stillWaiting, waitText } from "./wait.mjs";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

// --name too, as when the VM was started
const VM = { vm: { type: "string" }, name: { type: "string" } };

const vmOf = ({ vm, name }) => vm ?? name;
// For commands that are about a whole VM: its name alone, or with --vm.
function vmNamed(command, values, positionals) {
  if (positionals.length + (vmOf(values) !== undefined) > 1) usageError("name one VM", command);
  return positionals[0] ?? vmOf(values);
}

export function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  return minutes < 1 ? `${Math.max(0, Math.floor(ms / 1000))} s` : minutes < 120 ? `${minutes} min` : minutes < 2880 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} days`;
}

export function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => String(row[i]).length)));
  return rows.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

const iso = ms => ms && new Date(ms).toISOString();
export async function list(args) {
  const { values } = parse({ command: "list", args, options: { json: { type: "boolean" }, all: { type: "boolean" } }, help: `usage: tinydock list [--all] [--json]

The VMs that run now. With --all, also those that have stopped and keep their data on a
disk: tinydock start NAME starts them again. MEMORY is what a VM can use, and USES what it takes of
this computer now, with the emulator and checkpoints. Use their names with tinydock exec --vm NAME. In --json, sizes are in
bytes, and by says who started it: terminal, detach, program or ui.` });
  const all = await running(), stopped = stoppedOnes(all);
  if (values.json) { console.log(JSON.stringify([...all.map(({ socket, started, checkpoint, vms, ...entry }) => ({ ...entry, started: iso(started), checkpoint: iso(checkpoint), vms: vms.map(({ mem, ...vm }) => ({ ...vm, memory: mem * 2 ** 20 })) })), ...(values.all ? stopped.map(({ name, type, disk, share, network }) => ({ name, type, disk, shareDir: share, network, vms: [] })) : [])], null, 2)); return 0; }
  if (!all.length && !stopped.length) { say("no VM is running. Start one with tinydock"); return 0; }
  const rows = [["NAME", "STATE", "UP", "MEMORY", "USES", "DOCKER_HOST", "DISK"]];
  for (const entry of all) {
    const many = entry.vms.length > 1, up = entry.started ? duration(Date.now() - entry.started) : "";
    if (!entry.vms.length) rows.push([entry.name, entry.error ?? "starting", up, "", "", "", ""]);
    for (const [i, vm] of entry.vms.entries()) rows.push([entry.name + (many ? `/${i + 1}` : ""), vm.state, up, `${vm.mem} MiB`, i || !entry.uses ? "" : `${Math.round(entry.uses / 2 ** 20)} MiB`, i ? "" : entry.dockerHost ?? "no Docker", i ? "" : entry.disk ?? (entry.snapshot ? `copy of ${entry.snapshot}` : "in memory")]);
  }
  if (values.all) for (const { name, disk, mem } of stopped) rows.push([name, "stopped", "", mem ? `${mem} MiB` : "", "", "", disk]);
  if (rows.length > 1) console.log(table(rows)); else say("no VM is running");
  for (const { name, clockOffset } of all) if (clockOffset) say(`${name}: its clock is set to ${shown(new Date(Date.now() + clockOffset).toISOString())}`);
  for (const { name, busyPorts } of all) if (busyPorts?.length) say(`${name}: another program on this computer has port ${busyPorts.join(", ")}, so the container with it is not reachable from here`);
  if (stopped.length && !values.all) say(`stopped, with their data on a disk: ${stopped.map(({ name }) => name).join(", ")}. Start one again with tinydock start NAME`);
  return 0;
}

const stoppedOnes = all => machines().filter(({ disk }) => !all.some(entry => entry.disk === disk));

export async function start(args) {
  const { values, positionals } = parse({ command: "start", args, allowPositionals: true, options: { port: { type: "string" } }, help: `usage: tinydock start NAME [--port PORT]

Starts a VM or cluster again that has stopped and keeps its data on a disk, in the background
and with the options that it had. Their names are in tinydock list --all.` });
  if (positionals.length !== 1) usageError("name one VM. See tinydock list --all", "start");
  const [name] = positionals, all = await running(), stopped = stoppedOnes(all);
  const machine = stopped.find(machine => machine.name === name);
  if (!machine) {
    say(all.some(entry => entry.name === name) ? `${name} is already running` : stopped.length ? `no stopped VM has the name ${name}. These do: ${stopped.map(({ name }) => name).join(", ")}`
      : "no stopped VM keeps its data on a disk. Start a new one with tinydock --detach --name NAME --disk FILE");
    return 1;
  }
  const { againArgs } = await import("./ui/server.mjs"), { detach } = await import("./detach.mjs");
  return detach(againArgs(machine, { name, port: values.port ? Number(values.port) : machine.port }), name);
}

export async function env(args) {
  const { values, positionals } = parse({ command: "env", args, allowPositionals: true, options: VM, help: `usage: eval "$(tinydock env [NAME])"     or with --vm NAME

Prints the line that sets DOCKER_HOST for a running VM, and KUBECONFIG for Kubernetes. For a
new terminal, or a program that has a new shell for every command.` });
  const wanted = vmNamed("env", values, positionals);
  try {
    // Not the one of DOCKER_HOST: this is what sets it.
    const { entry } = choose(await running(), wanted, "");
    if (!entry.dockerHost) throw new Error(`${entry.name} ${entry.vms.length && entry.vms[0].state !== "starting" ? `has no Docker. Use tinydock exec --vm ${entry.name}` : "is still starting"}`);
    console.log([setting("DOCKER_HOST", entry.dockerHost), entry.kubeconfig && setting("KUBECONFIG", entry.kubeconfig)].filter(Boolean).join("\n"));
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function exec(args) {
  // The options end where the command starts: tinydock exec ls -l
  const takesValue = new Set(["--vm", "--name", "--cwd"]);
  let end = 0;
  while (end < args.length && args[end].startsWith("-") && args[end] !== "--") end += takesValue.has(args[end]) ? 2 : 1;
  const { values } = parse({ command: "exec", args: args.slice(0, end), options: { ...VM, cwd: { type: "string" }, detach: { type: "boolean" }, "no-console": { type: "boolean" } }, help: `usage: tinydock exec [--vm NAME] [--cwd DIR] [--detach] [--no-console] [COMMAND [ARG ...]]

Runs a command in a running VM, as root and outside its containers. Without COMMAND,
it opens a shell. One argument with spaces is a line for the shell:
  tinydock exec "ps aux | head"

  --vm NAME    which VM, if several are running (see tinydock list). NAME/2 is VM 2 of a cluster
  --cwd DIR    folder in the VM (default: this folder if --share has it, else /root).
               The folder of --share is /mnt/host in the VM
  --detach     do not wait: COMMAND goes on in the background, and its output is in a file
  --no-console fail with exit code 125 if the network of the VM is broken. Without it,
               COMMAND goes over the VM's console then, which takes some seconds

It ends with the exit code of COMMAND, or 255 if the connection ends before.
The shell is BusyBox ash, so what only bash knows does not work. For a shell in a
container, use docker exec.` });
  const command = args.slice(end);
  if (command[0] === "--") command.shift();
  try {
    if (values.detach && !command.length) usageError("--detach needs a command", "exec");
    const { entry, vm, session } = await connect(vmOf(values)), cwd = values.cwd ?? guestFolder(entry.shareDir, process.cwd());
    if (!values.detach) return await runSession(await session({ console: !values["no-console"] }), { args: commandLine(command), cwd, input: process.stdin });
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", data => { text += data; });
    const code = await runSession(await session({ console: !values["no-console"] }), { args: ["sh", "-c", DETACH, "sh", ...commandLine(command)], cwd, output, tty: false });
    const [, pid, log] = /^(\d+) (\S+)$/m.exec(text) ?? [];
    if (code === 125 && !pid) return code; // the reason is there already
    if (code !== 0 || !pid) throw new Error(`cannot start it: ${text.trim() || `exit code ${code}`}`);
    const name = entry.name + (entry.vms.length > 1 ? `/${vm}` : "");
    say(`it runs in the background as process ${pid}. Its output: tinydock exec --vm ${name} tail -f ${log}`);
    return 0;
  } catch (error) {
    say(error.message);
    return 255;
  }
}

// The end of the session may not reach the command, not even before it has begun.
const DETACH = `trap '' HUP
mkdir -p /var/log/exec && log=$(mktemp /var/log/exec/XXXXXX) || exit 1
setsid sh -c '"$@"; echo "[ended with exit code $?]"' sh "$@" >"$log" 2>&1 </dev/null &
echo "$! $log"`;

// Waits for one that is starting.
const connect = async wanted => {
  let entry, vm;
  for (let said = false; ; said = true) {
    ({ entry, vm } = choose(await running(), wanted));
    if (entry.error || (entry.vms[vm - 1]?.state ?? "starting") !== "starting") break;
    if (!said) say(`${entry.name} is starting`);
    await sleep(500);
  }
  return { entry, vm, session: ({ console = true } = {}) => request(entry, `/exec?vm=${vm}${console ? "" : "&console=0"}`, { method: "POST", upgrade: true }) };
};

// 90s, 10m: milliseconds, or NaN
function time(text) {
  const [, amount, unit = "s"] = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text) ?? [];
  return amount * { ms: 1, s: 1000, m: 60000, h: 3600000 }[unit];
}

export async function inspect(args) {
  const { values, positionals } = parse({ command: "inspect", args, allowPositionals: true, options: { ...VM, watch: { type: "string" }, json: { type: "boolean" } }, help: `usage: tinydock inspect [NAME] [--watch 1m] [--json]     or with --vm NAME

What runs in a VM: its containers and busiest processes, the CPU, memory and disk they use,
and what looks wrong, such as containers that failed or errors of the kernel. It looks for
one second and changes nothing. --json has all processes. For a cluster, it shows every VM.

--watch TIME looks for that long, such as 1m, and shows only what grows: memory, files in memory
(tmpfs), logs, connections, open files and threads of each container, and when a limit is reached.
For leaks, while the containers get their usual requests.` });
  const watch = values.watch === undefined ? undefined : time(values.watch) / 1000;
  if (watch !== undefined && !(watch >= 10)) usageError("--watch must be a time from 10s up, such as 1m", "inspect");
  const wanted = vmNamed("inspect", values, positionals);
  try {
    const { entry, vm } = await connect(wanted);
    // A cluster without a number: all of its VMs
    const numbers = entry.vms.length > 1 && !/\/\d+$/.test(wanted ?? "") ? entry.vms.flatMap(({ state }, i) => state === "ready" ? [i + 1] : []) : [vm];
    const reports = await Promise.all(numbers.map(async number => {
      const output = new PassThrough();
      let text = "";
      output.setEncoding("utf8").on("data", data => { text += data; });
      const code = await runSession(await request(entry, `/exec?vm=${number}`, { method: "POST", upgrade: true }), { args: ["sh", "-c", watch ? watchScript(watch, Math.min(30, Math.max(2, Math.round(watch / 20)))) : REPORT], output, tty: false });
      if (code !== 0) throw new Error(`cannot inspect the VM (exit code ${code})`);
      return { name: entry.name + (entry.vms.length > 1 ? `/${number}` : ""), ...(watch ? { grows: growth(text) } : facts(text)) };
    }));
    console.log(values.json ? JSON.stringify({ vms: reports }, null, 2) : reports.map(report => watch ? describeGrowth(report.grows, table, duration, report.name) : describe(report, table, duration)).join("\n\n\n"));
    return 0;
  } catch (error) { say(error.message); return 1; }
}

function run(command, dockerHost, interrupted, plain) { // plain: its output is what is wanted, and goes to stdout
  const env = { ...process.env, NODE_USE_ENV_PROXY: undefined };
  if (dockerHost) dockerEnv(env, dockerHost);
  return runSuite(process.platform === "win32" ? command : commandLine(command), undefined, env, interrupted, plain ? undefined : (_, data) => process.stderr.write(data)).catch(error => {
    if (error.interrupted) return 130;
    say(`cannot run ${command[0]}: ${error.code === "ENOENT" ? "there is no such command on this computer" : error.message}`);
    return 127;
  });
}

// The names of containers and services, by address
async function containerNames(dockerHost, names = new Map()) {
  const get = path => fetch(dockerHost.replace("tcp:", "http:") + path).then(answer => answer.ok ? answer.json() : []).catch(() => []);
  const [services, containers] = await Promise.all([get("/services"), get("/containers/json")]);
  for (const { Spec, Endpoint } of services) for (const { Addr } of Endpoint?.VirtualIPs ?? []) if (Addr) names.set(Addr.split("/")[0], Spec.Name);
  for (const { Names, NetworkSettings } of containers) for (const { IPAddress } of Object.values(NetworkSettings?.Networks ?? {})) if (IPAddress) names.set(IPAddress, Names[0].slice(1));
  return names;
}

// Finds a container by its name, its id, or the name of its service. Containers of a
// service have longer names than anybody types.
export function findOne(all, wanted) {
  const name = ({ Names, Id }) => Names?.[0]?.slice(1) ?? Id.slice(0, 12), exact = all.find(one => one.Names?.includes("/" + wanted)) ?? all.find(({ Id }) => wanted.length >= 4 && Id.startsWith(wanted));
  if (exact) return { name: wanted, vm: exact.VM, others: [] };
  const running = all.filter(({ State }) => State === "running"), label = (one, key) => one.Labels?.[key];
  const of = list => list.filter(one => [label(one, "com.docker.swarm.service.name"), label(one, "com.docker.compose.service")].includes(wanted));
  const found = [of(running), of(all), running.filter(one => label(one, "com.docker.swarm.service.name") && name(one).startsWith(wanted + "."))].find(list => list.length);
  return found && { name: name(found[0]), vm: found[0].VM, others: found.slice(1).map(name) };
}

// Which VM of a cluster has the container, as NAME/2, and its full name
async function withContainer(wanted, container) {
  const { entry } = await connect(wanted), many = entry.vms.length > 1, chosen = /\/\d+$/.test(wanted ?? "");
  if (!container && many && !chosen) say(`this is VM 1 of ${entry.vms.length}. For another one: --vm ${entry.name}/2`);
  if (!container || !entry.dockerHost) return { where: wanted, container };
  const found = findOne(await (await fetch(entry.dockerHost.replace("tcp:", "http:") + "/containers/json?all=1")).json(), container);
  if (!found) throw new Error(`there is no container ${container}`);
  if (found.others.length) say(`this is ${found.name}. Others: ${found.others.join(", ")}`);
  return { where: many && !chosen && found.vm ? `${entry.name}/${found.vm}` : wanted, container: found.name };
}

// What comes after -- is a command for this computer.
function split(args) {
  const at = args.indexOf("--");
  return at < 0 ? [args] : [args.slice(0, at), args.slice(at + 1)];
}

// Runs a program in the VM and shows its lines, until it ends or --seconds are
// over. With a command, that runs when the program watches, and is the end too.
async function follow({ vm, seconds, container, script, line, command, toEnd }) { // script() can refuse its arguments
  const limit = seconds === undefined ? undefined : Number(seconds);
  if (limit !== undefined && !(limit > 0)) usageError("--seconds must be a number above 0");
  try {
    if (command && !command.length) usageError("name a command after --");
    script(container); // refuses wrong arguments first
    const found = await withContainer(vm, container), program = script(found.container), { entry, session } = await connect(found.where), socket = await session();
    const output = new PassThrough();
    let result, timer, interrupt;
    const interrupted = new Promise(resolve => { interrupt = resolve; });
    output.setEncoding("utf8").on("data", watchedLines(begin, one => {
      const shown = line(one);
      if (shown !== undefined) console.log(shown);
    }));
    let over = false;
    const stop = () => { over = true; socket.destroy(); };
    const cancel = () => { interrupt({ interrupted: true }); stop(); };
    process.once("SIGINT", cancel);
    process.stdout.once("error", cancel); // tinydock trace web | head
    function begin() {
      if (limit) timer = setTimeout(stop, limit * 1000);
      if (!command) return;
      // Its output goes to stderr, so that stdout has only what was seen.
      result = run(command, entry.dockerHost, interrupted).finally(() => toEnd || setTimeout(stop, 1000)); // for what comes late
    }
    try {
      const code = await runSession(socket, { args: ["sh", "-c", program], output, tty: false });
      return await result ?? (toEnd && code === 130 ? 0 : code); // --count ends strace with Ctrl-C
    } catch (error) { if (over) return await result ?? 0; throw error; }
    finally { clearTimeout(timer); process.off("SIGINT", cancel); process.stdout.off("error", cancel); }
  } catch (error) { say(error.message); return 1; }
}

export async function trace(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "trace", args, allowPositionals: true, options: { ...VM, seconds: { type: "string" }, pid: { type: "string" }, json: { type: "boolean" }, errors: { type: "boolean" }, restart: { type: "boolean" }, all: { type: "boolean" }, count: { type: "boolean" } },
    help: `usage: tinydock trace CONTAINER [--restart] [--seconds N] [--errors | --all | --count]
       tinydock trace CONTAINER ... -- COMMAND   trace while COMMAND runs on this computer
       tinydock trace --pid PID ...        one process, with its number from tinydock inspect

What the programs in a container ask of Linux while they run: files they open, connections,
and programs they start. The container needs no preparation, and gets slower meanwhile.
A process that waits shows what it waits for.

COMMAND begins when the trace does, for example a request that fails:
  tinydock trace web --errors -- curl -s localhost:8080/orders
Its output goes to stderr, and its exit code is the result.

  --restart     start the container again, and trace it from its first moment
  --errors      only what failed, such as a missing file or a refused connection
  --all         everything, also reads and writes
  --count       a table at the end: how often, how long, how many errors
  --json        one JSON object per line
  --seconds N   stop after N seconds (default: until Ctrl-C)
  --vm NAME     which VM (see tinydock list)` });
  if (values.json && values.count) usageError("--json cannot be used with --count", "trace");
  if (values.pid === undefined ? positionals.length !== 1 : positionals.length || !/^\d+$/.test(values.pid)) usageError("name one container, or --pid with the number of a process", "trace");
  if (values.count && !(Number(values.seconds) > 0)) usageError("--count needs --seconds", "trace");
  if (values.restart && values.pid) usageError("--restart needs a container", "trace");
  let begun = !values.restart || values.count;
  return follow({ ...values, vm: vmOf(values), command, toEnd: values.count, container: positionals[0], seconds: values.count ? undefined : values.seconds, script: container => traceScript({ container, ...values }), // With --restart, strace also reports what works, such as the start of the program.
    line: text => !(begun ||= / execve\(.* = 0/.test(text)) || (values.errors && values.restart && !traceFailed(text)) || (!values.all && traceNoise(text)) || (values.errors && traceLater(text)) ? undefined : values.json ? JSON.stringify(traceCall(text)) : text });
}

export async function net(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "net", args, allowPositionals: true, options: { ...VM, seconds: { type: "string" }, json: { type: "boolean" } },
    help: `usage: tinydock net [CONTAINER] [--seconds N] [--json]
       tinydock net [CONTAINER] ... -- COMMAND   watch while COMMAND runs on this computer

The connections that containers open while it runs, with the names they looked up. A refused
one was blocked by --network, or nobody listens there. "no answer" comes after a second, and
the connection can still open later. "no name" is a name that does not
exist, or that --network blocks. Without CONTAINER, all containers and the VM itself.
A container that starts later is shown with its address.

  --seconds N   stop after N seconds (default: until Ctrl-C)
  --json        one JSON object per line
  --vm NAME     which VM (see tinydock list)` });
  if (positionals.length > 1) usageError("name one container, or none for all", "net");
  const line = netLines();
  return follow({ ...values, vm: vmOf(values), command, container: positionals[0], script: container => netScript(container), line: text => {
    const event = line(text);
    return event && (values.json ? JSON.stringify(event) : netText(event));
  } });
}

export async function why(args) {
  const { values, positionals } = parse({ command: "why", args, allowPositionals: true, options: { ...VM, json: { type: "boolean" } }, help: `usage: tinydock why CONTAINER [--vm NAME] [--json]
       tinydock why PID [--vm NAME] [--json]    one process, with its number from tinydock inspect
       tinydock why POD [--vm NAME] [--json]    in a Kubernetes cluster, or DEPLOYMENT for one of its
                                                pods. Others than in "default": NAMESPACE/POD

CONTAINER can also be a service of a swarm or of Compose.

Why a program hangs: what its processes wait for at this moment, who has it, and what that one
waits for in turn, up to the end of the chain. It follows locks on files, TCP connections, also
into other containers, pipes, sockets, child processes, and locks between threads.

It only reads what the kernel says, so nothing is stopped or slowed down. Run it while the
program hangs. In a cluster, it goes on in the other VMs. A program outside of the VMs is only
named. Locks inside a database are not visible: ask the database.

  --json        the same as JSON
  --vm NAME     which VM (see tinydock list)

What a program does while it runs: tinydock trace CONTAINER.` });
  if (positionals.length !== 1) usageError("name one container, or the number of a process", "why");
  try {
    let [wanted] = positionals, where = vmOf(values);
    const pods = new Map(), names = new Map(), guests = [], first = await connect(where);
    if (first.entry.type === "k3s") {
      const { pods: all = [], services = [] } = await request(first.entry, "/names", { method: "POST" }).catch(() => ({}));
      for (const { ip, name } of [...services, ...all]) if (ip) names.set(ip, name);
      for (const { uid, name } of all) pods.set(uid, name);
      const running = all.filter(({ phase, vm }) => phase === "Running" && vm);
      // Also the name of a deployment, for one of its pods
      const alike = running.filter(({ name }) => name === wanted), found = alike.length ? alike : running.filter(({ name }) => name.startsWith(wanted + "-"));
      if (!/^\d+$/.test(wanted) && found.length) {
        if (found.length > 1) say(`this is pod ${found[0].name}. Others: ${found.slice(1).map(({ name }) => name).join(", ")}`);
        [wanted, where] = [found[0].name, `${first.entry.name}/${found[0].vm}`];
      }
    }
    const found = await withContainer(where, /^\d+$/.test(wanted) || pods.size ? undefined : wanted);
    ({ where, container: wanted = wanted } = found);
    const { entry, vm } = await connect(where), many = entry.vms.length > 1;
    const get = path => fetch(entry.dockerHost.replace("tcp:", "http:") + path).then(answer => answer.ok ? answer.json() : []).catch(() => []);
    if (entry.dockerHost) await containerNames(entry.dockerHost, names);
    // One for each VM, so that a chain that comes back finds the same one again
    const looks = new Map(), look = number => {
      if (!looks.has(number)) looks.set(number, (async () => {
        const guest = new Guest(await request(entry, `/exec?vm=${number}`, { method: "POST", upgrade: true }));
        guests.push(guest);
        const others = () => Promise.all(entry.vms.flatMap(({ state }, i) => i + 1 !== number && state === "ready" ? [look(i + 1)] : []));
        return new Why(script => guest.run(script), { vm: many ? number : undefined, others, names, pods }).load();
      })());
      return looks.get(number);
    };
    try {
      const found = await (await look(vm)).explain(wanted);
      console.log(values.json ? JSON.stringify(found, null, 2) : whyText(found));
    } finally { await Promise.all(guests.map(guest => guest.end())); }
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function wait(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "wait", args, allowPositionals: true, options: { ...VM, timeout: { type: "string", default: "5m" }, json: { type: "boolean" } }, help: `usage: tinydock wait [NAME | PORT | URL ...] [--timeout 5m] [--json]
       tinydock wait ... -- COMMAND   and then run COMMAND on this computer

Waits until servers really answer. Docker says that a container runs while the program in it
is still starting, which can take long here.

  NAME    a container, a service of a swarm or a service of Compose. All of its containers must
          listen on their published ports, or without those on one that the image names, and
          be healthy if they have a health check. One that is done with exit code 0 is ready
  PORT    a port on this computer, such as 8080, must accept connections and keep them
  URL     such as http://localhost:8080/health must answer with a status below 400

Without any of them, it waits for all services and containers that run. It ends at once with exit code 1 if a
container fails or another program on this computer has its port, and after --timeout, such as 90s or 10m. It says what is still missing.

  --json        one JSON object with what each one is waiting for
  --vm NAME     which VM (see tinydock list)

  docker compose up -d && tinydock wait -- npm test` });
  const limit = time(values.timeout);
  if (!(limit > 0)) usageError("--timeout must be a time such as 90s or 10m", "wait");
  if (command && !command.length) usageError("name a command after --", "wait");
  let targets;
  try { targets = parseTargets(positionals); } catch (error) { usageError(error.message, "wait"); }
  try {
    const { entry } = await connect(vmOf(values)), begin = Date.now(), done = new Set();
    // One shell for each VM, as long as this waits
    const guests = new Map();
    const inside = async (vm, script) => {
      if (!guests.has(vm)) guests.set(vm, new Guest(await request(entry, `/exec?vm=${vm}`, { method: "POST", upgrade: true })));
      return guests.get(vm).run(script);
    };
    const docker = entry.dockerHost && (async path => {
      const answer = await fetch(entry.dockerHost.replace("tcp:", "http:") + path);
      if (answer.ok) return answer.json();
      if (answer.status === 404 || answer.status === 503) return;
      throw new Error((await answer.json().catch(() => ({}))).message ?? `Docker answers with ${answer.status}`);
    });
    if (!docker && targets.some(({ name }) => name)) throw new Error(`${entry.name} has no Docker, so name a port or an address`);
    if (!docker && !targets.length) throw new Error(`${entry.name} has no Docker. Name a port or an address to wait for`);
    const { hostname } = new URL(entry.dockerHost ?? "tcp://127.0.0.1"), probe = probesOf(hostname === "0.0.0.0" ? "127.0.0.1" : hostname);
    let results, known = new Map(), again = true, progress = begin, patience = 15000, taken;
    try {
      for (;;) {
        // The first look also decides what to wait for, so what ends later is not forgotten.
        const { busyPorts } = await request(entry, "/info");
        ({ targets, results } = await check({ targets, known, docker, inside, probe, busy: new Set(busyPorts), left: begin + limit - Date.now() }));
        for (const one of results) if (one.ready && !known.has(one.name)) {
          known.set(one.name, one);
          if (!done.has(one.name) && !values.json) say(waitText(one, Date.now() - begin));
          if (!done.has(one.name)) progress = Date.now();
          done.add(one.name);
        }
        // Such a program seldom ends by itself. But a port can be busy for a moment while tinydock opens it.
        taken = results.some(one => one.taken) ? taken ?? Date.now() : undefined;
        if (Date.now() - taken > 3000) for (const one of results) one.failed ||= one.taken;
        if (results.some(({ failed }) => failed) || Date.now() - begin >= limit) break;
        if (results.every(({ ready }) => ready)) {
          // The first ones can have failed while the last one still started.
          if (!again || results.length < 2) break;
          again = false;
          known = new Map();
          continue;
        }
        again = true;
        if (!values.json && Date.now() - progress >= patience) {
          for (const line of stillWaiting(results, !positionals.length)) say(line);
          progress = Date.now();
          patience = 60000;
        }
        await sleep(Math.min(500, Math.max(0, begin + limit - Date.now())));
      }
    } finally { await Promise.all([...guests.values()].map(guest => guest.end())); }
    const missing = results.filter(({ ready }) => !ready), ready = !missing.length;
    if (values.json) console.log(JSON.stringify({ ready, seconds: (Date.now() - begin) / 1000, targets: results.map(({ name, ready, failed, text }) => ({ name, ready, ...(failed && { failed }), text })) }, null, 2));
    else {
      if (!results.length) say("no container or service runs, so there is nothing to wait for");
      for (const one of missing) say(waitText(one));
      if (!ready && !missing.some(({ failed }) => failed)) say(`gave up after ${values.timeout}. Slow or stuck? See tinydock inspect and tinydock why`);
    }
    if (!ready) return 1;
    return command ? await run(command, entry.dockerHost, new Promise(resolve => process.once("SIGINT", () => resolve({ interrupted: true }))), true) : 0;
  } catch (error) { say(error.message); return 1; }
}

export async function sink(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "sink", args, allowPositionals: true, options: { ...VM, json: { type: "boolean" }, hosts: { type: "boolean" }, data: { type: "boolean", short: "A" } },
    help: `usage: tinydock sink [HOST ...] [--hosts | --data | --json]
       tinydock sink ... -- COMMAND   only what is sent while COMMAND runs on this computer

What a VM that was started with --network sink has sent, and to whom. Nothing of it left this
computer. Every name exists there, and every connection is answered: HTTP and HTTPS with
"200 ok", mail servers with "ok". Others are recorded without an answer.

  HOST          only what was for it: pay.example.com, "*.example.com" or 192.0.2.10
  --hosts       only which hosts, and how often
  -A, --data    also show the headers and the content
  --json        one JSON object per line, with everything
  --vm NAME     which VM (see tinydock list)

The VM and its containers trust the certificates of the sink. Answers of your own: tinydock mock.
A program that checks for its own certificate still notices.` });
  // tinydock sink npm test. A host can also have a name without a dot.
  const odd = positionals.find(host => !/^[\w.*:-]+$/.test(host)), short = positionals.find(host => !/[.*:]/.test(host));
  const notHost = odd => usageError(`${odd} is not a host such as pay.example.com. Put -- before a command`, "sink");
  if (odd !== undefined) notHost(odd);
  if (command && !command.length) usageError("name a command after --", "sink");
  try {
    const { entry } = await connect(vmOf(values));
    const read = async since => (await request(entry, `/sink?since=${since}`, { method: "POST" })).entries;
    let result = 0, last = 0;
    if (command) {
      last = (await read(0)).at(-1)?.id ?? 0;
      let interrupt;
      const interrupted = new Promise(resolve => { interrupt = resolve; }), cancel = () => interrupt({ interrupted: true });
      process.once("SIGINT", cancel);
      result = await run(command, entry.dockerHost, interrupted);
      process.off("SIGINT", cancel);
      await sleep(1200); // a connection that sends nothing is told after a second
    }
    const everything = await read(last), entries = positionals.length ? sinkTo(everything, positionals) : everything;
    if (!entries.length && short !== undefined) notHost(short);
    if (values.hosts && entries.length) console.log(sinkHosts(entries));
    else for (const one of entries) console.log(values.json ? sinkJson(one) : sinkText(one, values.data));
    if (!entries.length && everything.length) {
      const hosts = [...new Set(everything.map(({ host }) => host))];
      say(`nothing was sent to ${positionals.join(" or ")}, but to ${hosts.slice(0, 5).join(", ")}${hosts.length > 5 ? ` and ${hosts.length - 5} others` : ""}`);
    } else if (!entries.length) say(command ? "nothing was sent" : "nothing was sent so far");
    return result;
  } catch (error) { say(error.message); return 1; }
}

export async function mock(args) {
  const { values, positionals } = parse({ command: "mock", args, allowPositionals: true, options: { ...VM, json: { type: "boolean" }, clear: { type: "boolean" } },
    help: `usage: tinydock mock FILE       web addresses answer a VM as this file says, from now on
       tinydock mock --clear    without a file again
       tinydock mock            what holds now

Your programs keep the real addresses, also with https. FILE is JSON, and the first address
that fits is used:

  {
    "GET https://api.example.com/users/*": { "json": [{ "id": 1 }] },
    "POST https://pay.example.com/charge": [{ "status": 503 }, { "status": 201, "file": "paid.json" }],
    "https://slow.example.com":            { "delay": "5s", "text": "at last" },
    "down.example.com":                    { "fail": "reset" },
    "*":                                   { "status": 404 }
  }

An address can leave out the method, http:// or https://, and the path. * is any text. A query
is compared only if the address has one. A list gives its answers in turn, then the last again.
An answer has status, headers, json, text or file (beside FILE), delay, and fail: "reset"
breaks the connection, "hang" never answers. Two more are for requests that belong together:
  match   only for requests that have this text in a header or their content. In a list, such
          answers have their own turn, and come before those without match
  same    a header, such as "Idempotency-Key". A request with a value that had a 2xx answer gets
          that one again, at once

  --json        what it answers now, as JSON
  --vm NAME     which VM (see tinydock list)

Only the hosts in FILE end here, and nothing that is sent to them leaves. Without an answer for
a path, they say 404. All others are reached as before. With --network sink all end here, and
those without an answer say "200 ok". To start a VM like that: --mock FILE.

tinydock sink shows the requests. FILE is read once: run this again after a change.` });
  if (positionals.length > 1) usageError("name one file", "mock");
  if (values.clear && positionals.length) usageError("--clear takes no file", "mock");
  try {
    const { entry } = choose(await running(), vmOf(values));
    const query = positionals.length ? `?file=${encodeURIComponent(path.resolve(positionals[0]))}` : values.clear ? "?clear=1" : "";
    const now = await request(entry, `/mock${query}`, { method: "POST" });
    console.log(values.json ? JSON.stringify(now, null, 2) : mocksText(now.rules, now.network === "sink"));
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function record(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "record", args, allowPositionals: true, options: { ...VM, host: { type: "string", multiple: true, default: [] }, force: { type: "boolean", short: "f" } },
    help: `usage: tinydock record FILE [--host HOST ...] -- COMMAND
       tinydock record FILE [--host HOST ...]   until Ctrl-C

Keeps what real hosts answer a VM and its containers, over HTTP and HTTPS, as a FILE for
tinydock mock. COMMAND runs on this computer. Content that is no short text goes to a folder
beside FILE.

  --host HOST   only this one, such as api.example.com, *.example.com or nas.local:8080. Can be
                repeated. Without it, all on the ports 80 and 443
  -f, --force   replace FILE
  --vm NAME     which VM (see tinydock list)

What programs send is not kept, neither headers nor content. Their passwords and keys are also
taken out of the answers, together with cookies, known kinds of tokens, and fields such as
access_token. In addresses, * takes their place. This cannot find everything, and names,
mail addresses and other private data stay: read FILE before you share it.

Containers from before do not trust the certificates that this needs. Create them in COMMAND.` });
  if (positionals.length !== 1) usageError("name the file to write", "record");
  if (command && !command.length) usageError("name a command after --", "record");
  const file = path.resolve(positionals[0]), folder = file.replace(/\.json$/i, "") + "-answers";
  if (!values.force) for (const one of [file, folder]) if (fs.existsSync(one)) usageError(`${one} exists. Use --force to replace it`, "record");
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) usageError(`there is no folder ${path.dirname(file)}`, "record");
  try {
    const { entry } = await connect(vmOf(values));
    const { last } = await request(entry, `/record?on=1&hosts=${encodeURIComponent(values.host.join(","))}`, { method: "POST" });
    let result = 0, interrupt, answers;
    const interrupted = new Promise(resolve => { interrupt = resolve; }), cancel = () => interrupt({ interrupted: true });
    process.on("SIGINT", cancel).on("SIGTERM", cancel);
    try {
      if (command) result = await run(command, entry.dockerHost, interrupted);
      else { say("recording. Ctrl-C ends it and writes the file"); await interrupted; }
    } finally {
      ({ answers } = await request(entry, "/record", { method: "POST" }));
      process.off("SIGINT", cancel).off("SIGTERM", cancel);
    }
    const { mocks, files, removed, skipped } = mockFile(answers, { folder: path.basename(folder) });
    const refused = new Set((await request(entry, `/sink?since=${last}`, { method: "POST" })).entries.filter(({ protocol, note }) => protocol === "tls" && note).map(({ host }) => host));
    for (const one of skipped) say(`not kept: ${one}`);
    if (refused.size) say(`not kept: ${[...refused].join(", ")}, because a program there did not trust the certificates of tinydock. Create its container again while this runs`);
    const count = Object.keys(mocks).length;
    if (!count) { say("no answers to keep"); return result || 1; }
    // Only the names that this command gives.
    if (values.force && fs.existsSync(folder)) for (const name of fs.readdirSync(folder)) if (/^\d+-/.test(name)) fs.rmSync(path.join(folder, name));
    if (files.size) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const [name, content] of files) fs.writeFileSync(path.join(folder, name), content, { mode: 0o600 });
    fs.writeFileSync(file, JSON.stringify(mocks, null, 2) + "\n", { mode: 0o600 });
    say(`${count} ${count === 1 ? "address" : "addresses"} in ${positionals[0]}${files.size ? `, ${files.size} ${files.size === 1 ? "file" : "files"} in ${path.relative(process.cwd(), folder)}` : ""}. ${removed ? `${removed} ${removed === 1 ? "secret" : "secrets"} taken out` : "No secrets found"}: read it before you share it`);
    say(`use it with tinydock mock ${positionals[0]}`);
    return result;
  } catch (error) { say(error.message); return 1; }
}

export async function network(args) {
  const { values, positionals } = parse({ command: "network", args, allowPositionals: true, options: { ...VM, json: { type: "boolean" }, clear: { type: "boolean" } },
    help: `usage: tinydock network LIST       what a VM and its containers can reach from now on
       tinydock network --clear    everything that this computer can
       tinydock network            what holds now

LIST is as for tinydock --network: none, sink, or a list such as public,lan,pypi.org:443.
Others are refused at once. With silent in the list, such as public,silent, they never answer,
as behind many routers. With silent alone, nobody does.
Open connections that LIST does not allow are cut. Those to the VM's own ports stay.
With sink, nothing leaves: see tinydock sink --help. Containers from before do not trust its
certificates, so https fails in them. Create them again.

  --json        what holds now, as JSON
  --vm NAME     which VM (see tinydock list)

This holds until the VM stops. tinydock reset does not change it.` });
  if (positionals.length > 1) usageError("write the list without spaces, such as public,lan", "network");
  if (values.clear && positionals.length) usageError("--clear takes no list", "network");
  try {
    const { entry } = choose(await running(), vmOf(values));
    const query = positionals.length ? `?rules=${encodeURIComponent(positionals[0])}` : values.clear ? "?clear=1" : "";
    const now = await request(entry, `/network${query}`, { method: "POST" });
    if (values.json) console.log(JSON.stringify(now, null, 2));
    else {
      say(`${entry.name} can reach ${now.network === null ? "everything that this computer can" : describeNetwork(now.network)}${now.closed ? `. ${now.closed} open ${now.closed === 1 ? "connection was" : "connections were"} cut` : ""}`);
      if (now.mock && now.network !== "sink") say(`hosts in ${now.mock} are answered by tinydock`);
    }
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function capture(all) {
  const [args, command] = split(all);
  const { values, positionals } = parse({ command: "capture", args, allowPositionals: true, options: { ...VM, write: { type: "string", short: "w" }, json: { type: "boolean" }, data: { type: "boolean", short: "A" }, seconds: { type: "string" }, count: { type: "string", short: "c" }, all: { type: "boolean" }, container: { type: "string" } },
    help: `usage: tinydock capture [--container NAME] [FILTER] [-w FILE] [--data | --json]
       tinydock capture [FILTER] ... -- COMMAND   while COMMAND runs on this computer

Every packet that enters or leaves the VM, taken outside of it: nothing runs in the VM, and
nothing in it can notice or stop this. It works for any system in the VM, also while it
starts. Packets between containers of one VM do not leave it. For those, use --container.

FILTER is as for tcpdump: host, net, port, portrange, src, dst, tcp, udp, icmp, arp, ip, ip6,
and, or, not, ( ). A host can be a name that the VM looked up meanwhile. For example:
  tinydock capture tcp port 5432 and not host 10.0.2.2
  tinydock capture -w traffic.pcap -- npm test
  tinydock capture --container web --data tcp port 80

  --container NAME   all packets of this container, also to other containers and to itself. This runs
                     tcpdump in the VM, until the container stops or restarts
  -w, --write FILE   write the packets to FILE for Wireshark or tcpdump -r. "-" is stdout.
                     With --data or --json, they are shown as well
  -A, --data         also show what the packets carry, as text
  --json             one JSON object per line. With --data, their content too
  -c, --count N      stop after N packets
  --seconds N        stop after N seconds (default: until Ctrl-C)
  --all              also tinydock's own connections: the Docker API and tinydock exec
  --vm NAME          which VM (see tinydock list)

To record from the very first packet: tinydock --capture FILE` });
  const number = option => {
    const value = values[option];
    if (value !== undefined && !(Number(value) > 0)) usageError(`--${option} must be a number above 0`, "capture");
    return value === undefined ? undefined : Number(value);
  };
  const seconds = number("seconds"), count = number("count");
  if (values.write === "-" && (values.json || values.data)) usageError("-w - cannot be used with --json or --data", "capture");
  if (command && !command.length) usageError("name a command after --", "capture");
  let test, file;
  try { test = packetFilter(positionals.join(" ")); } catch (error) { usageError(error.message, "capture"); }
  try {
    let { container } = values, where = vmOf(values), script = container !== undefined && captureScript(container);
    if (script && values.all) throw new Error("--all is not for one container: tinydock's own connections do not go there");
    if (script) {
      ({ where, container } = await withContainer(where, container));
      script = captureScript(container);
    }
    const { entry, vm, session } = await connect(where);
    if (values.write && values.write !== "-") file = fs.openSync(values.write, "w", 0o600);
    const write = values.write && (data => file === undefined ? process.stdout.write(data) : fs.writeSync(file, data));
    const socket = script ? await session() : await request(entry, `/capture?vm=${vm}${values.all ? "&all=1" : ""}`, { upgrade: true });
    write?.(pcapHeader());
    const decode = decoder(entry.dockerHost ? await containerNames(entry.dockerHost) : undefined);
    let shown = 0, over = false, result, interrupt;
    const interrupted = new Promise(resolve => { interrupt = resolve; });
    const stop = () => { over = true; socket.destroy(); };
    const cancel = () => { interrupt({ interrupted: true }); stop(); };
    const begin = () => { if (command) result = run(command, entry.dockerHost, interrupted).finally(() => setTimeout(stop, 300)); }; // for what comes late
    const read = pcapReader(raw => {
      const packet = decode(raw);
      if (over || !test(packet)) return;
      if (write) write(pcapRecord(raw));
      if (!write || values.json || values.data) console.log(values.json ? packetJson(packet, values.data) : packetText(packet) + (values.data && packet.length ? "\n" + payloadText(packet) : ""));
      if (++shown === count) stop();
    }, script ? begin : undefined);
    let failed;
    if (script) {
      const output = new PassThrough(), errors = new PassThrough();
      let why = "";
      output.on("data", read);
      errors.setEncoding("utf8").on("data", text => { why += text; });
      runSession(socket, { args: ["sh", "-c", script], output, errors, tty: false }).then(code => { if (code) failed = why.trim() || `tcpdump ended with exit code ${code}`; }, () => {});
    } else {
      socket.on("data", read);
      begin();
    }
    socket.on("error", () => {});
    process.once("SIGINT", cancel);
    process.stdout.once("error", cancel); // tinydock capture | head
    const timer = seconds && setTimeout(stop, seconds * 1000);
    await new Promise(resolve => socket.once("close", resolve));
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    process.stdout.off("error", cancel);
    if (failed && !over) throw new Error(failed);
    if (file !== undefined) { fs.closeSync(file); say(`${shown} packets in ${values.write}`); }
    else if (!shown) say("no packets");
    if (!over) say(script ? `${container} or ${entry.name} has stopped` : `${entry.name} has stopped`);
    return await result ?? 0;
  } catch (error) { say(error.message); return 1; }
}

// Not one VM of a cluster: the others would go on without it.
async function whole(wanted, action) {
  const { entry } = choose(await running(), wanted);
  if (entry.type !== "vm" && /\/\d+$/.test(wanted ?? "")) throw new Error(`${action} is for all VMs of a cluster together: --vm ${entry.name}`);
  return entry;
}

const change = (action, done, text) => async args => {
  const { values, positionals } = parse({ command: action, args, allowPositionals: true, options: { ...VM, json: { type: "boolean" } }, help: text });
  const wanted = vmNamed(action, values, positionals);
  try {
    const { entry } = choose(await running(), wanted), number = entry.vms.length > 1 && /\/(\d+)$/.exec(wanted ?? "")?.[1];
    const answer = await request(entry, `/${action}${number ? `?vm=${number}` : ""}`, { method: "POST" });
    if (values.json) console.log(JSON.stringify({ name: entry.name, ...(number && { vm: Number(number) }), ...answer }));
    else say(`${entry.name}${number ? `/${number}` : ""} ${typeof done === "function" ? done(answer) : done}`);
    return 0;
  } catch (error) { say(error.message); return 1; }
};
export async function clock(args) {
  // A time in the past begins like an option.
  const at = args.findIndex(arg => /^-\d/.test(arg));
  const { values, positionals } = parse({ command: "clock", args: at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 1)], allowPositionals: true, options: { ...VM, json: { type: "boolean" } }, help: `usage: tinydock clock [TIME] [--vm NAME] [--json]

Shows the clock of a VM and its containers, or sets it. It runs on from there, also after tinydock reset
and tinydock resume, until tinydock stops. date -s in the VM lasts for two minutes at most.

  tinydock clock "2026-12-31 23:59:50"    UTC, or with a zone: "2026-12-31 23:59:50 +01:00"
  tinydock clock +3d                      later than now in the VM: s, m, h, d, w. -1h30m: earlier
  tinydock clock now                      the real time again

For what ends or happens at a time: certificates, tokens, jobs at night, the turn of the year. A
cluster has one clock. Timeouts and sleep do not get shorter: programs that wait still do. With a
wrong date, HTTPS from the VM to real servers fails.` });
  const text = at < 0 ? positionals[0] : args[at];
  if (positionals.length + (at >= 0) > 1) usageError("one time, in quotes if it has a space", "clock");
  const wanted = text === undefined ? {} : parseClock(text);
  if (!wanted) usageError(`${text} is not a time. Examples: "2026-12-31 23:59:50", +3d, now`, "clock");
  try {
    const entry = await whole(vmOf(values), "clock"), { time, offset } = await request(entry, "/clock?" + new URLSearchParams(wanted), { method: "POST" });
    if (values.json) console.log(JSON.stringify({ name: entry.name, time, offset }));
    else say(`${entry.name}: ${shown(time)}${offset ? `, ${duration(Math.abs(offset))} ${offset > 0 ? "ahead of" : "behind"} the real time` : ""}`);
    return 0;
  } catch (error) { say(error.message); return 1; }
}
const shown = time => `${time.slice(0, 19).replace("T", " ")} UTC`;

export async function share(args) {
  const { values, positionals } = parse({ command: "share", args, allowPositionals: true, options: { ...VM, off: { type: "boolean" }, json: { type: "boolean" } }, help: `usage: tinydock share DIR [--vm NAME] [--json]
       tinydock share [--off] [--vm NAME]

Shows a folder of this computer to a VM that runs, like --share at its start: at /mnt/host, and with
the same paths as here for docker run -v and Compose. The VM can read and change everything in it.
Without DIR, it says which folder that is. A VM has one at a time.

  --off        take it away. Containers that use it get errors` });
  if (positionals.length > 1 || (values.off && positionals.length)) usageError("name one folder, or --off", "share");
  try {
    const entry = await whole(vmOf(values), "share"), query = values.off ? { off: 1 } : positionals.length ? { dir: path.resolve(positionals[0]) } : {};
    const { shareDir } = await request(entry, "/share?" + new URLSearchParams(query), { method: "POST" });
    if (values.json) console.log(JSON.stringify({ name: entry.name, shareDir }));
    else say(shareDir ? `${entry.name} has ${shareDir} at /mnt/host` : `${entry.name} has no folder of this computer`);
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function slow(args) {
  const text = { type: "string" };
  const { values, positionals } = parse({ command: "slow", args, allowPositionals: true, options: { ...VM, network: text, loss: text, rate: text, disk: text, off: { type: "boolean" }, json: { type: "boolean" } }, help: `usage: tinydock slow CONTAINER [--network 200ms] [--loss 5%] [--rate 1mbit] [--disk 100ms | --disk fail]
       tinydock slow CONTAINER [--off] [--json]

Gives one container a bad network or disk, while it runs. The others stay as they are. Without
options, it says what is on.

  --network TIME   everything that it sends comes later, so each answer does too
  --loss SHARE     that part of its packets gets lost
  --rate SPEED     it sends at most so much: kbit or mbit
  --disk TIME      each time a program makes sure that its data is on the disk (fsync), it waits so long
  --disk fail      these fail with an input/output error. Databases often stop then
  --off            all is normal again. A restart of the container does that too
  --vm NAME        which VM, if several are running (see tinydock list)

--network, --loss and --rate belong together: name all that you want. Connections inside the container
are not slower, so measure from another container or from this computer. With --disk, tinydock trace cannot look at the container.` });
  const { off, json, vm, name, ...wanted } = values, wrong = wrongSlow(wanted);
  if (positionals.length !== 1) usageError("name one container", "slow");
  if (wrong) usageError(wrong, "slow");
  if (off && Object.keys(wanted).length) usageError("--off takes nothing else", "slow");
  try {
    slowScript(positionals[0], wanted); // refuses a wrong name first
    const { where, container } = await withContainer(vmOf(values), positionals[0]), script = slowScript(container, { ...wanted, off });
    const { session } = await connect(where), output = new PassThrough();
    let answer = "";
    output.setEncoding("utf8").on("data", data => { answer += data; });
    const code = await runSession(await session(), { args: ["sh", "-c", script], output, tty: false });
    if (code !== 0) throw new Error(answer.trim() || `exit code ${code}`);
    const on = answer.trim().split("\n").map(line => line.trim()).filter(line => /^(network|disk) /.test(line));
    if (json) console.log(JSON.stringify({ container, network: on.find(line => line.startsWith("network"))?.replace(/^network \S+ /, ""), disk: on.find(line => line.startsWith("disk"))?.slice(5) }));
    else say(`${container}: ${on.length ? on.map(line => line.replace(/^network (\S+) /, "network ($1) ")).join(", ") : "network and disk are normal"}`);
    if (!json && on.some(line => line.startsWith("network"))) say("connections inside the container, such as docker exec with a client there, are as fast as before. Measure from another container or from this computer");
    return 0;
  } catch (error) { say(error.message); return 1; }
}

// Which of the running VMs are linked: [{ first, second, options }]
const linesOf = all => all.flatMap(({ name, link }) => (link?.peers ?? []).filter(({ options }) => options).map(peer => ({ first: peer.first, second: peer.first === name ? peer.name : name, options: peer.options, holder: name })));

export async function link(args) {
  const text = { type: "string" }, flag = { type: "boolean" };
  const { values, positionals } = parse({ command: "link", args, allowPositionals: true, options: { network: text, loss: text, rate: text, ports: text, back: text, cut: flag, off: flag, json: flag }, help: `usage: tinydock link NAME NAME [--network 200ms] [--loss 5%] [--rate 1mbit] [--ports 443] [--back none]
       tinydock link NAME NAME --cut | --off
       tinydock link [--json]

Lets two running VMs reach each other: tinydock link office datacenter. In office, programs and
containers then find the other as datacenter, and the other way round. Each also has an address for
all others, from 10.0.2.101 on, which it keeps until it stops. Without names, it lists the links.

Each command describes the whole line. Give it again to change the line, or without options for a
normal one. Connections stay open meanwhile.

  --network TIME   each answer comes so much later
  --loss SHARE     that part of the packets gets lost, each way
  --rate SPEED     at most so much, each way: kbit or mbit
  --ports LIST     what the first can reach in the second: ports such as 80,443,8000-8100, or all, or
                   none. The rest does not answer, as behind a firewall
  --back LIST      the same for the second in the first. Default: all, or none with --ports
  --cut            nothing passes, and nobody is told. The link stays
  --off            take the link away

Each VM keeps its own rules for the internet (--network at its start), and can stop or go back to a
checkpoint alone. Connections to it then end. tinydock checkpoint --linked and reset --linked are for all that
are linked. Docker's API in a VM (port 2375) stays closed for the others. Not for clusters.` });
  const { off, json, ...options } = values, [first, second] = positionals, wrong = wrongLine(options);
  if (wrong) usageError(wrong, "link");
  if (positionals.length !== 2 && (positionals.length || Object.keys(options).length || off)) usageError("name two VMs", "link");
  if (off && Object.keys(options).length) usageError("--off takes nothing else", "link");
  if (options.cut && Object.keys(options).length > 1) usageError("--cut takes nothing else", "link");
  try {
    let all = await running();
    if (first !== undefined) {
      if (first === second) throw new Error("name two different VMs");
      const [one, two] = positionals.map(name => choose(all, name).entry);
      for (const { name, type, link } of [one, two]) if (!link) throw new Error(type === "vm" ? `${name} was started by an older tinydock. Start it again` : `${name} is a cluster. Links are between single VMs`);
      const holder = [one, two].find(({ link }, i) => link.peers.some(peer => peer.options && peer.name === [two, one][i].name)) ?? one, other = holder === one ? two : one;
      if (off && !holder.link.peers.some(({ name }) => name === other.name)) throw new Error(`${first} and ${second} are not linked`);
      const used = new Set(all.map(({ link }) => link?.address));
      const free = () => { for (let i = 101; i < 255; i++) { const address = `10.0.2.${i}`; if (!used.has(address)) { used.add(address); return address; } } throw new Error("too many VMs are linked"); };
      const own = holder.link.address ?? free(), address = other.link.address ?? free();
      await request(holder, "/link?" + new URLSearchParams({ peer: other.name, own, address, first, ...(off ? { off: 1 } : options) }), { method: "POST" });
      if (off) { if (json) console.log(JSON.stringify({ first, second, linked: false })); else say(`${first} and ${second} are not linked any more`); return 0; }
      all = await running();
    }
    const at = name => all.find(one => one.name === name)?.link?.address;
    const lines = linesOf(all).filter(line => first === undefined || (line.first === first && line.second === second)).map(({ first, second, options }) => ({ first, second, addresses: { [first]: at(first), [second]: at(second) }, options }));
    if (json) console.log(JSON.stringify(first === undefined ? lines : { ...lines[0], linked: true }));
    else if (!lines.length) say("no VMs are linked. Link two with tinydock link NAME NAME");
    else for (const { first, second, options } of lines) say(`${first} (${at(first)}) and ${second} (${at(second)}) are linked: ${lineText(first, second, options)}`);
    return 0;
  } catch (error) { say(error.message); return 1; }
}

// This VM and all that it reaches over links
function linkedTo(all, start) {
  const found = [all.find(({ name }) => name === start.name) ?? start];
  for (const { link } of found) for (const { name } of link?.peers ?? []) {
    const next = all.find(one => one.name === name);
    if (next && !found.includes(next)) found.push(next);
  }
  if (found.length === 1) throw new Error(`${start.name} is not linked with another VM. See tinydock link`);
  return found;
}

// Nothing passes between them meanwhile, so that they fit together.
async function together(action, name, clock, start) {
  const members = linkedTo(await running(), start), post = (entry, route, query = {}) => request(entry, `/${route}?${new URLSearchParams(query)}`, { method: "POST" });
  let query;
  if (action === "checkpoint") query = { name: name ?? "", group: randomUUID() };
  else {
    const own = name ?? start.link.last, groups = members.map(({ link }) => link.groups[own]);
    if (own === undefined || !groups[0] || groups.some(group => group !== groups[0])) throw new Error(`${members.map(({ name }) => name).join(" and ")} have no checkpoint${name ? ` ${name}` : ""} that they made together. Make one with tinydock checkpoint --linked`);
    query = { name: own, ...(clock && { clock: 1 }) };
  }
  try {
    await Promise.all(members.map(entry => post(entry, "hold", { on: 1 })));
    const results = await Promise.allSettled(members.map(entry => post(entry, action, query)));
    const failed = results.findIndex(({ status }) => status === "rejected");
    if (failed >= 0) throw new Error(`${members[failed].name}: ${results[failed].reason.message}`);
    return { names: members.map(({ name }) => name), checkpoint: query.name || undefined, ms: Math.max(...results.map(({ value }) => value.ms)), bytes: results.reduce((sum, { value }) => sum + (value.bytes ?? 0), 0) };
  } finally { await Promise.allSettled(members.map(entry => post(entry, "hold"))); }
}

const PAUSE = `usage: tinydock pause [NAME] [--json]     or with --vm NAME
       tinydock resume [NAME] [--json]

pause stops a whole VM at once: every program, and its clock. Programs do not notice, so
nothing in it runs into a timeout meanwhile. Other computers do, if it is connected to them.
Docker does not answer until tinydock resume. To look into one container while it stands
still, use docker pause, and then tinydock exec or inspect.

A cluster stops with all its VMs. With NAME/2, only that one stops. For the others it is a
machine that is lost, until tinydock resume.`;
export const pause = change("pause", "is paused. Continue with tinydock resume", PAUSE), resume = change("resume", "runs again", PAUSE);

const CHECKPOINT = `usage: tinydock checkpoint [NAME]            remember the running VM as it is now: containers, their data and memory
       tinydock reset [NAME] [--clock]       go back to that, as often as you like
       tinydock checkpoint --list            which there are
       tinydock checkpoint --delete NAME     forget one

With names there can be several, and you can go from each to each. Without a name, checkpoint
replaces the one that has none, and reset goes to the one last made or gone back to.
Checkpoints are in memory, and gone when tinydock stops. To keep a prepared VM in files, see
tinydock snapshot --help. A further one takes only the memory that is different.
The VMs of a cluster are remembered at one moment, and go back together.

  --linked      this VM and all that are linked with it, see tinydock link --help. They fit together
                then: connections between them stay open. A checkpoint made like that goes back like that
  --clock       with reset: the clock goes back too, to when the checkpoint was made. Without it,
                the clock goes on, as if nothing had happened
  --vm NAME     which VM. Without: the one that DOCKER_HOST names, or the only one
  --json        one JSON object, with name, ms and bytes`;
const seconds = ms => `${(ms / 1000).toFixed(1)} s`, mib = bytes => `${Math.round(bytes / 2 ** 20)} MiB`;

const named = action => async args => {
  const linked = { linked: { type: "boolean" } }, more = action === "checkpoint" ? { list: { type: "boolean" }, delete: { type: "string" } } : { clock: { type: "boolean" } };
  const { values, positionals } = parse({ command: action, args, allowPositionals: true, options: { ...VM, json: { type: "boolean" }, ...linked, ...more }, help: CHECKPOINT });
  const [name] = positionals, listing = values.list || values.delete !== undefined;
  if (positionals.length > 1 || (listing && (name || (values.list && values.delete !== undefined)))) usageError("one name, or --list, or --delete NAME", action);
  try {
    const entry = await whole(vmOf(values), action);
    if (values.linked) {
      if (listing) usageError("--linked is for making a checkpoint and going back", action);
      const { names, ...answer } = await together(action, name, values.clock, entry), all = names.join(", ").replace(/, (?=[^,]*$)/, " and ");
      if (values.json) console.log(JSON.stringify({ names, ...answer }));
      else if (action === "checkpoint") say(`${all} have a checkpoint${name ? ` ${name}` : ""} together, made in ${seconds(answer.ms)}. It takes ${mib(answer.bytes)} of this computer's memory, beside --mem`);
      else say(`${all} are back at the checkpoint${answer.checkpoint ? ` ${answer.checkpoint}` : ""} after ${seconds(answer.ms)}`);
      return 0;
    }
    const query = listing ? values.delete !== undefined && { drop: values.delete } : { ...(name && { name }), ...(values.clock && { clock: 1 }) };
    const answer = await request(entry, `/${listing ? "checkpoints" : action}${query ? "?" + new URLSearchParams(query) : ""}`, { method: "POST" });
    if (values.json) console.log(JSON.stringify({ name: entry.name, ...answer }));
    else if (values.delete !== undefined) say(`${entry.name} has forgotten the checkpoint ${values.delete}`);
    else if (listing) {
      if (!answer.checkpoints.length) say(`${entry.name} has no checkpoint`);
      for (const one of answer.checkpoints) console.log(`${one.current ? "*" : " "} ${(one.name || "(no name)").padEnd(20)}  ${new Date(one.made).toLocaleTimeString("en-GB")}  ${mib(one.bytes)}`);
    }
    else if (action === "checkpoint") say(`${entry.name} has a checkpoint${name ? ` ${name}` : ""}, made in ${seconds(answer.ms)}. It takes ${mib(answer.bytes)} of this computer's memory, beside --mem`);
    else say(`${entry.name} is back at the checkpoint${answer.checkpoint ? ` ${answer.checkpoint}` : ""} after ${seconds(answer.ms)}`);
    return 0;
  } catch (error) { say(error.message); return 1; }
};
export const checkpoint = named("checkpoint"), reset = named("reset");

export async function diff(args) {
  const { values, positionals } = parse({ command: "diff", args, allowPositionals: true, options: { ...VM, json: { type: "boolean" }, all: { type: "boolean", short: "a" } }, help: `usage: tinydock diff [CHECKPOINT] [--all | --json]
       tinydock diff CHECKPOINT CHECKPOINT

What has changed in the VM since tinydock checkpoint: containers, images and volumes, packages,
files, firewall rules, kernel settings, mounts, listening ports and processes. + is new, - is gone,
~ has changed, and ! deserves a look: setuid programs, files that anyone can write, and files whose
date says that they are older than their change. Without a name, it is the checkpoint last made or
gone back to. With two, what is different from the first to the second.

What a second run of a script changes: run it, tinydock checkpoint once, run it again, tinydock diff.

  -a, --all     every line, also each file in a new folder
  --json        one JSON object, with everything
  --vm NAME     which VM (see tinydock list)

Files of a new package are only counted. Files inside a container: docker diff CONTAINER.
Not compared: files in volumes, and what is in /run, /dev and /mnt. For a cluster, it shows every
VM. What Kubernetes runs is inside its nodes: see kubectl get all -A.` });
  const [name, to] = positionals;
  if (positionals.length > 2) usageError("at most two checkpoints", "diff");
  try {
    const entry = await whole(vmOf(values), "diff");
    const found = await request(entry, `/diff${name ? "?" + new URLSearchParams({ name, ...(to && { to }) }) : ""}`, { method: "POST" });
    if (values.json) console.log(JSON.stringify(found, null, 2));
    else if ((found.vms ?? [found]).some(({ changes, incomplete }) => changes.length || incomplete)) {
      if (found.vms) console.log(found.vms.map(one => `== VM ${one.vm}\n${diffText(one, { all: values.all }) || "no change"}`).join("\n\n"));
      else console.log(diffText(found, { all: values.all }));
    }
    else say(`no change ${to ? `from ${name} to ${to}` : `in ${entry.name}`}. Files in containers and volumes are not compared: see docker diff`);
    return 0;
  } catch (error) { say(error.message); return 1; }
}

export async function stop(args) {
  const { values, positionals } = parse({ command: "stop", args, allowPositionals: true, options: { ...VM, "power-cut": { type: "boolean" }, all: { type: "boolean" }, json: { type: "boolean" } }, help: `usage: tinydock stop [NAME ...] [--power-cut] [--json]
       tinydock stop --all

Stops VMs and clusters like Ctrl-C in their terminal, and waits until they have. With --disk
their data is on disk then. What is in memory is lost. Names are in tinydock list. Without
one, it is the VM that DOCKER_HOST names, or the only one.

--power-cut pulls the plug: no program can end or save anything. With --disk, tinydock start NAME
shows what a server makes of that. For one machine of a cluster: tinydock pause --vm NAME/2.` });
  const cut = values["power-cut"];
  if (cut && values.all) usageError("--power-cut needs a name", "stop");
  if (values.all && (positionals.length || vmOf(values))) usageError("--all takes no names", "stop");
  try {
    const all = await running(), names = [...positionals, ...vmOf(values) ? [vmOf(values)] : []];
    if (names.some(name => name.includes("/"))) throw new Error("one VM of a cluster stops with tinydock cluster stop N");
    const chosen = values.all ? all : names.length ? names.map(name => choose(all, name).entry) : [choose(all).entry];
    if (!chosen.length) say("no VM is running");
    const results = await Promise.all(chosen.map(async ({ name, pid, ...entry }) => {
      try {
        if (cut && entry.by === "program") throw new Error("a program has started this one, and only that can stop it so");
        await request(entry, cut ? "/stop?power=cut" : "/stop", { method: "POST" });
        for (const limit = Date.now() + 150000; Date.now() < limit; await sleep(100)) {
          if (!(await running()).some(other => other.name === name && other.pid === pid)) { if (!values.json) say(`${name} ${cut ? "has lost its power" : "has stopped"}`); return 0; }
        }
        throw new Error("it is still running after 150 seconds");
      } catch (error) { say(`${name}: ${error.message}`); return 1; }
    }));
    if (values.json) console.log(JSON.stringify({ stopped: chosen.filter((_, i) => !results[i]).map(({ name }) => name) }));
    return Math.max(0, ...results);
  } catch (error) { say(error.message); return 1; }
}
