// tinydock list and exec, for VMs that run in another terminal.
import { commandLine, runSession } from "./exec.mjs";
import { guestFolder } from "./host-paths.mjs";
import { choose, request, running } from "./registry.mjs";
import { parse, say, usageError } from "./cli.mjs";
import { describe, facts, netLines, netScript, netText, REPORT, traceCall, traceNoise, traceScript } from "./inspect.mjs";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

// --name too, as when the VM was started
const VM = { vm: { type: "string" }, name: { type: "string" } };

const vmOf = ({ vm, name }) => vm ?? name;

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
  const { values } = parse({ command: "list", args, options: { json: { type: "boolean" } }, help: `usage: tinydock list [--json]

The VMs that run now. Use their names with tinydock exec --vm NAME. In --json, sizes are in
bytes, and by says who started it: terminal, detach, program or ui.` });
  const all = await running();
  if (values.json) { console.log(JSON.stringify(all.map(({ socket, started, checkpoint, vms, ...entry }) => ({ ...entry, started: iso(started), checkpoint: iso(checkpoint), vms: vms.map(({ mem, ...vm }) => ({ ...vm, memory: mem * 2 ** 20 })) })), null, 2)); return 0; }
  if (!all.length) { say("no VM is running. Start one with tinydock"); return 0; }
  const rows = [["NAME", "STATE", "UP", "MEMORY", "DOCKER_HOST", "DISK"]];
  for (const entry of all) {
    const many = entry.vms.length > 1, up = entry.started ? duration(Date.now() - entry.started) : "";
    if (!entry.vms.length) rows.push([entry.name, entry.error ?? "starting", up, "", "", ""]);
    for (const [i, vm] of entry.vms.entries()) rows.push([entry.name + (many ? `/${i + 1}` : ""), vm.state, up, `${vm.mem} MiB`, i ? "" : entry.dockerHost ?? "no Docker", i ? "" : entry.disk ?? (entry.snapshot ? `copy of ${entry.snapshot}` : "in memory")]);
  }
  console.log(table(rows));
  return 0;
}

export async function exec(args) {
  // The options end where the command starts: tinydock exec ls -l
  const takesValue = new Set(["--vm", "--name", "--cwd"]);
  let end = 0;
  while (end < args.length && args[end].startsWith("-") && args[end] !== "--") end += takesValue.has(args[end]) ? 2 : 1;
  const { values } = parse({ command: "exec", args: args.slice(0, end), options: { ...VM, cwd: { type: "string" } }, help: `usage: tinydock exec [--vm NAME] [--cwd DIR] [COMMAND [ARG ...]]

Runs a command in a running VM, as root and outside its containers. Without COMMAND,
it opens a shell. One argument with spaces is a line for the shell:
  tinydock exec "ps aux | head"

  --vm NAME    which VM, if several are running (see tinydock list). NAME/2 is VM 2 of a cluster
  --cwd DIR    folder in the VM (default: this folder if --share has it, else /root)

It ends with the exit code of COMMAND, or 255 if the connection ends before.
For a shell in a container, use docker exec.` });
  const command = args.slice(end);
  if (command[0] === "--") command.shift();
  try {
    const { entry, session } = await connect(vmOf(values));
    return await runSession(await session(), { args: commandLine(command), cwd: values.cwd ?? guestFolder(entry.shareDir, process.cwd()), input: process.stdin });
  } catch (error) {
    say(error.message);
    return 255;
  }
}

// Waits for one that is starting.
const connect = async wanted => {
  let entry, vm;
  for (let said = false; ; said = true) {
    ({ entry, vm } = choose(await running(), wanted));
    if (entry.error || (entry.vms[vm - 1]?.state ?? "starting") !== "starting") break;
    if (!said) say(`${entry.name} is starting`);
    await sleep(500);
  }
  return { entry, vm, session: () => request(entry, `/exec?vm=${vm}`, { method: "POST", upgrade: true }) };
};

export async function inspect(args) {
  const { values } = parse({ command: "inspect", args, options: { ...VM, json: { type: "boolean" } }, help: `usage: tinydock inspect [--vm NAME] [--json]

What runs in a VM: its containers and busiest processes, the CPU, memory and disk they use,
and what looks wrong, such as containers that failed or errors of the kernel. It looks for
one second and changes nothing. --json has all processes. For a cluster, it shows every VM.` });
  try {
    const { entry, vm } = await connect(vmOf(values));
    // A cluster without a number: all of its VMs
    const numbers = entry.vms.length > 1 && !/\/\d+$/.test(vmOf(values) ?? "") ? entry.vms.flatMap(({ state }, i) => state === "ready" ? [i + 1] : []) : [vm];
    const reports = await Promise.all(numbers.map(async number => {
      const output = new PassThrough();
      let text = "";
      output.setEncoding("utf8").on("data", data => { text += data; });
      const code = await runSession(await request(entry, `/exec?vm=${number}`, { method: "POST", upgrade: true }), { args: ["sh", "-c", REPORT], output, tty: false });
      if (code !== 0) throw new Error(`cannot inspect the VM (exit code ${code})`);
      return { name: entry.name + (entry.vms.length > 1 ? `/${number}` : ""), ...facts(text) };
    }));
    console.log(values.json ? JSON.stringify({ vms: reports }, null, 2) : reports.map(report => describe(report, table, duration)).join("\n\n\n"));
    return 0;
  } catch (error) { say(error.message); return 1; }
}

// The VM of a cluster that runs a container, as NAME/2.
async function withContainer(wanted, container) {
  const { entry } = await connect(wanted);
  if (entry.vms.length < 2 || /\/\d+$/.test(wanted ?? "") || !container) {
    if (entry.vms.length > 1 && !/\/\d+$/.test(wanted ?? "")) say(`this is VM 1 of ${entry.vms.length}. For another one: --vm ${entry.name}/2`);
    return wanted;
  }
  const list = await (await fetch(entry.dockerHost.replace("tcp:", "http:") + "/containers/json?all=1")).json();
  const found = list.find(({ Id, Names }) => Names.includes("/" + container) || Id.startsWith(container));
  if (!found) throw new Error(`there is no container ${container}`);
  return found.VM ? `${entry.name}/${found.VM}` : wanted;
}

// Runs a program in the VM and shows its lines, until it ends or --seconds are over.
async function follow({ vm, seconds, container, script, line }) { // script() can refuse its arguments
  const limit = seconds === undefined ? undefined : Number(seconds);
  if (limit !== undefined && !(limit > 0)) usageError("--seconds must be a number above 0");
  try {
    const program = script(), { session } = await connect(await withContainer(vm, container)), socket = await session();
    const output = new PassThrough();
    let rest = "";
    output.setEncoding("utf8").on("data", data => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const one of lines) { const shown = line(one); if (shown !== undefined) console.log(shown); }
    });
    let over = false;
    const stop = () => { over = true; socket.destroy(); };
    process.once("SIGINT", stop);
    process.stdout.once("error", stop); // tinydock trace web | head
    const timer = limit && setTimeout(stop, limit * 1000);
    try { return await runSession(socket, { args: ["sh", "-c", program], output, tty: false }); }
    catch (error) { if (over) return 0; throw error; }
    finally { clearTimeout(timer); process.off("SIGINT", stop); process.stdout.off("error", stop); }
  } catch (error) { say(error.message); return 1; }
}

export async function trace(args) {
  const { values, positionals } = parse({ command: "trace", args, allowPositionals: true, options: { ...VM, seconds: { type: "string" }, pid: { type: "string" }, json: { type: "boolean" }, errors: { type: "boolean" }, all: { type: "boolean" }, count: { type: "boolean" } },
    help: `usage: tinydock trace CONTAINER [--seconds N] [--errors | --all | --count]
       tinydock trace --pid PID ...        one process, with its number from tinydock inspect

What the programs in a container ask of Linux while they run: files they open, connections,
and programs they start. The container needs no preparation, and gets slower meanwhile.
A process that waits shows what it waits for.

  --errors      only what failed, such as a missing file or a refused connection
  --all         everything, also reads and writes
  --count       a table at the end: how often, how long, how many errors
  --json        one JSON object per line
  --seconds N   stop after N seconds (default: until Ctrl-C)
  --vm NAME     which VM (see tinydock list)` });
  if (values.json && values.count) usageError("--json cannot be used with --count", "trace");
  if (values.pid === undefined ? positionals.length !== 1 : positionals.length || !/^\d+$/.test(values.pid)) usageError("name one container, or --pid with the number of a process", "trace");
  if (values.count && !(Number(values.seconds) > 0)) usageError("--count needs --seconds", "trace");
  return follow({ ...values, vm: vmOf(values), container: positionals[0], seconds: values.count ? undefined : values.seconds, script: () => traceScript({ container: positionals[0], ...values }), line: text => !values.all && traceNoise(text) ? undefined : values.json ? JSON.stringify(traceCall(text)) : text });
}

export async function net(args) {
  const { values, positionals } = parse({ command: "net", args, allowPositionals: true, options: { ...VM, seconds: { type: "string" }, json: { type: "boolean" } },
    help: `usage: tinydock net [CONTAINER] [--seconds N] [--json]

The connections that containers open while it runs, with the names they looked up. A refused
one was blocked by --network, or nobody listens there. "no name" is a name that does not
exist, or that --network blocks. Without CONTAINER, all containers and the VM itself.
A container that starts later is shown with its address.

  --seconds N   stop after N seconds (default: until Ctrl-C)
  --json        one JSON object per line
  --vm NAME     which VM (see tinydock list)` });
  if (positionals.length > 1) usageError("name one container, or none for all", "net");
  const line = netLines();
  return follow({ ...values, vm: vmOf(values), container: positionals[0], script: () => netScript(positionals[0]), line: text => {
    const event = line(text);
    return event && (values.json ? JSON.stringify(event) : netText(event));
  } });
}

const change = (action, done, text) => async args => {
  const { values } = parse({ command: action, args, options: { ...VM, json: { type: "boolean" } }, help: text });
  try {
    const { entry } = choose(await running(), vmOf(values));
    const answer = await request(entry, "/" + action, { method: "POST" });
    if (values.json) console.log(JSON.stringify({ name: entry.name, ...answer }));
    else say(`${entry.name} ${typeof done === "function" ? done(answer) : done}`);
    return 0;
  } catch (error) { say(error.message); return 1; }
};
const PAUSE = `usage: tinydock pause [--vm NAME] [--json]
       tinydock resume [--vm NAME] [--json]

pause stops a whole VM at once: every program, and its clock. Programs do not notice, so
nothing in it runs into a timeout meanwhile. Other computers do, if it is connected to them.
Docker does not answer until tinydock resume. To look into one container while it stands
still, use docker pause, and then tinydock exec or inspect.`;
export const pause = change("pause", "is paused. Continue with tinydock resume", PAUSE), resume = change("resume", "runs again", PAUSE);

const CHECKPOINT = `usage: tinydock checkpoint [--vm NAME] [--json]   remember the running VM as it is now: containers, their data and memory
       tinydock reset [--vm NAME] [--json]        go back to that, as often as you like

A checkpoint is in memory, and gone when tinydock stops. To keep a prepared VM in files,
see tinydock snapshot --help. A new checkpoint replaces the one before. Without --vm, it is
the VM that DOCKER_HOST names, or the only one. --json gives the name, ms and bytes.`;
const seconds = ms => `${(ms / 1000).toFixed(1)} s`;
export const checkpoint = change("checkpoint", ({ ms, bytes }) => `has a checkpoint, made in ${seconds(ms)}. It takes ${Math.round(bytes / 2 ** 20)} MiB of memory`, CHECKPOINT);
export const reset = change("reset", ({ ms }) => `is back at the checkpoint after ${seconds(ms)}`, CHECKPOINT);

export async function stop(args) {
  const { values, positionals } = parse({ command: "stop", args, allowPositionals: true, options: { ...VM, all: { type: "boolean" }, json: { type: "boolean" } }, help: `usage: tinydock stop [NAME ...] [--json]
       tinydock stop --all

Stops VMs and clusters like Ctrl-C in their terminal, and waits until they have. With --disk
their data is on disk then. What is in memory is lost. Names are in tinydock list. Without
one, it is the VM that DOCKER_HOST names, or the only one.` });
  if (values.all && (positionals.length || vmOf(values))) usageError("--all takes no names", "stop");
  try {
    const all = await running(), names = [...positionals, ...vmOf(values) ? [vmOf(values)] : []];
    if (names.some(name => name.includes("/"))) throw new Error("one VM of a cluster stops with tinydock cluster stop N");
    const chosen = values.all ? all : names.length ? names.map(name => choose(all, name).entry) : [choose(all).entry];
    if (!chosen.length) say("no VM is running");
    const results = await Promise.all(chosen.map(async ({ name, pid, ...entry }) => {
      try {
        await request(entry, "/stop", { method: "POST" });
        for (const limit = Date.now() + 150000; Date.now() < limit; await sleep(100)) {
          if (!(await running()).some(other => other.name === name && other.pid === pid)) { if (!values.json) say(`${name} has stopped`); return 0; }
        }
        throw new Error("it is still running after 150 seconds");
      } catch (error) { say(`${name}: ${error.message}`); return 1; }
    }));
    if (values.json) console.log(JSON.stringify({ stopped: chosen.filter((_, i) => !results[i]).map(({ name }) => name) }));
    return Math.max(0, ...results);
  } catch (error) { say(error.message); return 1; }
}
