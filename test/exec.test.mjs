import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { commandLine, openSession, runSession } from "../lib/exec.mjs";
import { frame, Session } from "../lib/session.mjs";
import { terminalOn } from "../lib/terminal.mjs";
import { choose, register, request, running } from "../lib/registry.mjs";

// The guest's helper is a usual Linux program, so it can be tested here.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-exec-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const tdio = path.join(dir, "tdio");
const flags = process.platform === "linux" && spawnSync("pkg-config", ["--cflags", "--libs", "fuse3"], { encoding: "utf8" });
const built = flags?.status === 0 && spawnSync("gcc", ["-O1", "-o", tdio, path.join(import.meta.dirname, "../rootfs/tdio.c"), ...flags.stdout.trim().split(/\s+/)], { encoding: "utf8" });
const guest = { timeout: 20000, skip: built?.status === 0 ? false : "needs Linux, gcc and libfuse3" };

const rules = [];
const relay = { forwardLocal: async (ip, port) => ({ host_port: port, id: port }), unforward: async id => rules.push(id) };
const vm = { run: async script => ({ rc: 0, output: execFileSync(tdio, script.split("\n").at(-1).split(" ").slice(1), { encoding: "utf8" }) }) };
async function exec(args, { input, tty = false, act, ...options } = {}) {
  const output = new PassThrough(), errors = new PassThrough(), text = ["", ""];
  output.on("data", data => { text[0] += data; act?.(text[0], socket, from); });
  errors.on("data", data => { text[1] += data; });
  Object.assign(output, { columns: 100, rows: 30 });
  const from = act ? Object.assign(new PassThrough(), { setRawMode() {} }) : input;
  const socket = await openSession(vm, relay, "ip");
  const code = await runSession(socket, { args, input: from, output, errors, tty, term: "xterm", ...options });
  return { code, output: text[0], errors: text[1] };
}

test("a command's output, errors and exit code come back", guest, async () => {
  assert.deepEqual(await exec(["sh", "-c", "echo out; echo wrong >&2; exit 7"]), { code: 7, output: "out\n", errors: "wrong\n" });
  assert.equal((await exec(["pwd"], { cwd: "/usr" })).output, "/usr\n");
  assert.equal((await exec(["printf", "%s|", "a b", "", "ä"])).output, "a b||ä|");
  assert.equal((await exec(["sh", "-c", "kill -9 $$"])).code, 137);
  const missing = await exec(["no-such-program"]);
  assert.equal(missing.code, 127);
  assert.match(missing.errors, /not found in the VM/);
  assert.ok(rules.length >= 5);
});

test("a VM without an address says so", async () => {
  await assert.rejects(openSession(vm, relay, ""), /no address/);
});

test("large input and output pass through whole", guest, async () => {
  const input = Buffer.alloc(3 * 2 ** 20, "0123456789abcdef"), from = new PassThrough();
  from.end(input);
  assert.equal((await exec(["wc", "-c"], { input: from })).output.trim(), String(input.length));
  assert.equal((await exec(["head", "-c", "3000000", "/dev/zero"])).output.length, 3000000);
  // A command that does not read its input
  const unread = new PassThrough();
  unread.end(input);
  assert.equal((await exec(["true"], { input: unread })).code, 0);
});

test("a slow reader gets the whole output, although the connection has ended", guest, async () => {
  for (let i = 0; i < 5; i++) {
    const socket = await openSession(vm, relay, "ip"), output = new PassThrough({ highWaterMark: 1000 }), errors = new PassThrough();
    let size = 0;
    const done = (async () => { for await (const chunk of output) { size += chunk.length; await sleep(15); } })();
    assert.equal(await runSession(socket, { args: ["head", "-c", "1000000", "/dev/zero"], output, errors, tty: false }), 0);
    output.end();
    await done;
    assert.equal(size, 1000000);
  }
});

test("a command line that the VM would cut off is refused", guest, async () => {
  const many = Array.from({ length: 1000 }, (_, i) => String(i));
  assert.equal((await exec(["sh", "-c", "echo $#", ...many.slice(4)])).output, "995\n");
  await assert.rejects(exec(["echo", ...many]), /1000 arguments/);
});

test("tinydock waits for the reader of its output before it ends", async () => {
  const cli = JSON.stringify(new URL("../lib/cli.mjs", import.meta.url).href);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { exit } from ${cli}; process.stdout.write("x".repeat(3000000)); await exit(3);`], { stdio: ["ignore", "pipe", "inherit"] });
  await sleep(300);
  let size = 0;
  child.stdout.on("data", data => { size += data.length; });
  assert.deepEqual(await once(child, "close"), [3, null]);
  assert.equal(size, 3000000);
});

test("a terminal has a size, line editing and Ctrl-C", guest, async () => {
  let step = 0;
  const { output, code } = await exec(["sh"], { tty: true, act(text, socket, from) {
    if (step === 0) { step = 1; from.write("stty size; echo T=$TERM; sleep 30\n"); }
    if (step === 1 && /30 100[^]*T=xterm/.test(text)) { step = 2; setTimeout(() => from.write("\x03"), 200); setTimeout(() => from.write("exit 5\n"), 500); }
  } });
  assert.match(output, /30 100/);
  assert.equal(code, 5);
});

test("a wrong token does not take the place of the launcher, and a lost connection ends the command", guest, async () => {
  const token = "a".repeat(48), port = Number((await vm.run(`tdio exec ${token}`)).output);
  const wrong = net.connect(port, "127.0.0.1");
  wrong.on("error", () => {}).end("b".repeat(48));
  await new Promise(resolve => wrong.once("close", resolve));
  const socket = net.connect(port, "127.0.0.1");
  socket.write(token);
  const file = path.join(dir, "ended");
  const done = runSession(socket, { args: ["sh", "-c", `trap 'echo hup > ${file}; exit' HUP; echo up; sleep 20 & wait`], term: "",
    output: Object.assign(new PassThrough(), { write: () => { socket.destroy(); return true; } }) });
  await assert.rejects(done, /connection to the VM ended/);
  for (let i = 0; !fs.existsSync(file) && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(fs.existsSync(file));
});

test("a shell opens without TERM", guest, async () => {
  const input = Object.assign(new PassThrough(), {}); input.end("echo $TERM\n");
  const { code, output } = await exec([], { input, term: "" });
  assert.equal(code, 0);
  assert.match(output, /^dumb$/m);
});

test("one argument with spaces is a line for the shell", () => {
  assert.deepEqual(commandLine(["ps aux | head"]), ["sh", "-c", "ps aux | head"]);
  assert.deepEqual(commandLine(["ps", "a b"]), ["ps", "a b"]);
  assert.deepEqual(commandLine(["ps"]), ["ps"]);
});

test("running VMs have names, and those that ended are forgotten", async () => {
  const vms = path.join(dir, "vms"), info = () => ({ type: "vm", started: 1, vms: [{ state: "ready" }] });
  const session = async () => { throw new Error("the VM is still starting"); };
  const first = await register({ info, session, dir: vms });
  const second = await register({ info: () => ({ ...info(), started: 2 }), session, dir: vms, actions: { double: ({ n }) => ({ n: n * 2 }) } });
  assert.deepEqual([first.name, second.name], ["tinydock", "tinydock-2"]);
  await assert.rejects(register({ info, session, dir: vms, name: "tinydock" }), /already running/);
  await assert.rejects(register({ info, session, dir: vms, name: "../x" }), /--name/);
  fs.writeFileSync(path.join(vms, "old.json"), JSON.stringify({ name: "old", pid: 2 ** 22 + 1, socket: path.join(vms, "old.sock") }));
  const all = await running(vms);
  assert.deepEqual(all.map(({ name }) => name), ["tinydock", "tinydock-2"]);
  assert.equal(fs.existsSync(path.join(vms, "old.json")), false);
  assert.throws(() => choose([], undefined, ""), /no VM is running.*old ended without tinydock stop.*tinydock -- sh/);
  assert.throws(() => choose(all, "old"), /no VM with the name old.*old ended without/);
  assert.throws(() => choose(all, undefined, ""), /several are running: tinydock, tinydock-2/);
  assert.equal(choose(all, "tinydock-2").entry, all[1]);
  assert.throws(() => choose(all, "tinydock/2"), /no VM 2/);
  all[1].dockerHost = "tcp://127.0.0.1:2400";
  assert.equal(choose(all, undefined, "tcp://localhost:2400").entry, all[1]);
  assert.throws(() => choose(all, "x"), /no VM with the name x/);
  assert.throws(() => choose([], undefined, ""), /no VM is running/);
  assert.deepEqual(await request(all[1], "/double?n=4", { method: "POST" }), { n: 8 });
  await assert.rejects(request(all[0], "/exec", { upgrade: true }), /still starting/);
  if (process.platform !== "win32") assert.equal(fs.statSync(all[0].socket).mode & 0o777, 0o600);
  first.close(); second.close();
  assert.deepEqual(await running(vms), []);
  assert.deepEqual(fs.readdirSync(vms), []);
});

// A VM whose network lets nothing in. Its programs are those of this computer, apart from ip and netstat.
function closedVM(t, missing = "address") {
  const bin = fs.mkdtempSync(path.join(dir, "bin-")), state = { missing, jobs: [], reached: false };
  const tool = (name, text) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  tool("ip", `case "$MISSING $*" in
    "down link "*) echo "2: eth0: <BROADCAST> state DOWN" ;; *" link "*) echo "2: eth0: <BROADCAST,UP,LOWER_UP>" ;;
    "address "*addr*) ;; *addr*) echo "2: eth0 inet 10.0.2.16/24 scope global" ;;
    "route "*route*) exit 2 ;; *) echo "10.0.2.2 dev eth0 src 10.0.2.16" ;; esac`);
  // Its connections are over this computer's loopback, where a wrong caller could be, too.
  tool("netstat", `want=$([ "$1" = -tln ] && echo 0A || echo 01)
cat /proc/net/tcp | while read -r n here there st rest; do [ "$st" = "$want" ] || continue
  port=$(printf %d "0x\${here##*:}"); [ "$want" = 01 ] && echo "tcp 0 0 h:$port x ESTABLISHED" || echo "tcp 0 0 h:$port x LISTEN"
done`);
  tool("usleep", "sleep 0.01");
    const run = script => new Promise(resolve => {
    const child = spawn("sh", ["-c", script.replaceAll("/run/tinydock-console", path.join(dir, "console"))], { env: { ...process.env, MISSING: state.missing, PATH: `${bin}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    state.jobs.push(script);
    child.stdout.on("data", data => { output += data; });
    child.stderr.on("data", data => { output += data; });
    child.on("exit", () => {}).on("close", rc => resolve({ rc: rc ?? 1, output }));
  });
  // The launcher's end of the connection is open, as with the relay, and nothing passes.
  const deaf = net.createServer(socket => { socket.on("error", () => {}).resume(); });
  t.after(() => deaf.close());
  const open = async ({ through, console } = {}) => {
    if (!deaf.listening) await once(deaf.listen(0, "127.0.0.1"), "listening");
    const token = Math.random().toString(16).slice(2).padEnd(48, "0"), port = Number(execFileSync(tdio, ["exec", token], { encoding: "utf8", argv0: "tdio" }));
    const socket = net.connect(through ? port : deaf.address().port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(token);
    return Object.assign(new Session({ run, lockedOut: false }, socket, { ip: "10.0.2.16", port, token, console }, 100), { port, token });
  };
  return Object.assign(state, { run, open });
}
async function over(session, args, { input, tty = false, act } = {}) {
  const output = Object.assign(new PassThrough(), { columns: 80, rows: 24 }), errors = new PassThrough(), text = ["", ""];
  output.on("data", data => { text[0] += data; });
  errors.on("data", data => { text[1] += data; act?.(text[1]); });
  const code = await runSession(session, { args, cwd: "/", input: tty ? Object.assign(new PassThrough(), { setRawMode() {} }) : input, output, errors, tty, term: "xterm" });
  return { code, output: text[0], errors: text[1] };
}

test("the name of one that crashed is free, also when its process number lives on", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-reg-")), file = path.join(dir, "db.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const info = () => ({ vms: [] }), socket = process.platform === "win32" ? "\\\\.\\pipe\\tinydock-nobody" : path.join(dir, "nobody.sock");
  fs.writeFileSync(file, JSON.stringify({ name: "db", pid: process.pid, socket }));
  const entry = await register({ name: "db", info, dir });
  await assert.rejects(register({ name: "db", info, dir }), /already running/);
  entry.close();
  fs.writeFileSync(file, JSON.stringify({ name: "db", pid: process.pid, socket }));
  assert.deepEqual(await running(dir), []);
  assert.equal(fs.existsSync(file), false);
});

test("without a network, a command goes over the console", guest, async t => {
  const vm = closedVM(t);
  const { code, output, errors } = await over(await vm.open(), ["sh", "-c", "pwd; printf '%s|' \"$@\"; echo wrong >&2; exit 7", "sh", "it's", "", "ä b"], { });
  assert.deepEqual([code, output], [7, "/\nit's||ä b|"]);
  assert.match(errors, /eth0 no longer has the address 10\.0\.2\.16[^]*over the VM's console instead[^]*\nTo repair it:\n {2}tinydock exec "ip link set eth0 up[^]*wrong\n$/);
  const from = new PassThrough(), input = Buffer.from([...Array(70000).keys()].map(i => i % 256));
  from.end(input);
  assert.equal((await over(await vm.open(), ["sh", "-c", "md5sum | cut -c1-32"], { input: from })).output.trim(), createHash("md5").update(input).digest("hex"));
  for (const [missing, reason] of [["down", /eth0 is switched off/], ["route", /no route to 10\.0\.2\.2/], ["none", /perhaps because of a firewall/]]) {
    vm.missing = missing;
    const { code, output, errors } = await over(await vm.open(), ["echo", "here"], { tty: true });
    assert.equal(code, 0, output + errors);
    assert.match(output + errors, reason);
    assert.match(output, /here\r\n/);
  }
});

test("without a network, a command can fail instead of going over the console", guest, async t => {
  const vm = closedVM(t), file = path.join(dir, "never");
  const { code, output, errors } = await over(await vm.open({ console: false }), ["sh", "-c", `echo x > ${file}`]);
  assert.deepEqual([code, output], [125, ""]);
  assert.match(errors, /no longer has the address 10\.0\.2\.16\. The command has not begun\.\nTo repair it:/);
  assert.doesNotMatch(errors, /console/);
  await sleep(100);
  assert.equal(fs.existsSync(file), false);
  // One that gets through is not affected.
  assert.deepEqual(await over(await vm.open({ through: true, console: false }), ["echo", "fine"]), { code: 0, output: "fine\n", errors: "" });
});

test("a command that has begun does not begin again over the console", guest, async t => {
  const vm = closedVM(t), file = path.join(dir, "once"), add = `echo x >> ${file}`;
  // It came in, and nothing comes back: the connection from here is a deaf one, another did it.
  const session = await vm.open(), other = net.connect(session.port, "127.0.0.1");
  await once(other, "connect");
  other.write(session.token);
  const done = runSession(other, { args: ["sh", "-c", add], cwd: "/", output: new PassThrough(), errors: new PassThrough(), tty: false });
  await done;
  const { code, errors } = await over(session, ["sh", "-c", add]);
  assert.equal(code, 125);
  assert.match(errors, /has begun, but its answer cannot leave the VM[^]*To repair it:\n {2}tinydock exec "ip link set eth0 up; ip addr replace 10\.0\.2\.16\/24 /);
  assert.equal(fs.readFileSync(file, "utf8"), "x\n");
  // And after the console took it, nobody else can bring it in, also with the right token.
  const second = await vm.open(), slow = over(second, ["sh", "-c", `${add}; sleep 0.5`]);
  while (fs.readFileSync(file, "utf8") !== "x\nx\n") await sleep(20);
  await assert.rejects(once(net.connect(second.port, "127.0.0.1"), "connect"), /ECONNREFUSED/);
  assert.equal((await slow).code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "x\nx\n");
});

test("a command that is only slow stays where it is", guest, async t => {
  const vm = closedVM(t, "none"), { code, output, errors } = await over(await vm.open({ through: true }), ["sh", "-c", "sleep 0.6; echo late"]);
  assert.deepEqual([code, output, errors], [0, "late\n", ""]);
  assert.equal(vm.jobs.length, 1);
});

test("what cannot pass over the console is not begun", guest, async t => {
  const vm = closedVM(t), file = path.join(dir, "not"), much = new PassThrough(), open = new PassThrough();
  const shell = await over(await vm.open(), [], { tty: true });
  assert.equal(shell.code, 125);
  assert.match(shell.output + shell.errors, /a shell needs the network. Single commands can/);
  much.end(Buffer.alloc(2 ** 20));
  assert.match((await over(await vm.open(), ["sh", "-c", `cat > ${file}`], { input: much })).errors, /more than 256 KiB of input/);
  open.write("half");
  assert.match((await over(await vm.open(), ["sh", "-c", `cat > ${file}`], { input: open })).errors, /input has not ended/);
  assert.equal(fs.existsSync(file), false);
});

test("Ctrl-C and a lost connection end a command on the console", guest, async t => {
  const vm = closedVM(t), session = await vm.open(), started = Date.now();
  const { code, output, errors } = await over(session, ["sh", "-c", "echo first; sleep 20"], { act: text => { if (/console instead/.test(text)) setTimeout(() => session.write(frame("K", Buffer.from([2]))), 400); } });
  assert.deepEqual([code, output], [143, "first\n"], errors);
  const file = path.join(dir, "gone"), left = await vm.open();
  over(left, ["sh", "-c", `trap 'echo hup > ${file}; exit' HUP; echo up > ${file}; sleep 20 & wait`]).catch(() => {});
  while (!fs.existsSync(file) || !fs.readFileSync(file, "utf8")) await sleep(20);
  left.destroy();
  while (!/hup/.test(fs.readFileSync(file, "utf8"))) await sleep(20);
  assert.ok(Date.now() - started < 10000);
});

test("a program without a terminal can open one", guest, async () => {
  const until = async (terminal, pattern) => { while (!pattern.test(terminal.text)) await once(terminal, "data", { signal: AbortSignal.timeout(5000) }); };
  const open = async options => {
    const terminal = terminalOn(await openSession(vm, relay, "ip"), { cwd: "/", ...options });
    terminal.text = "";
    terminal.on("data", data => { terminal.text += data; });
    return terminal;
  };
  const terminal = await open({ command: ["sh"], columns: 100, rows: 30 });
  terminal.write("stty size; echo T=$TERM; pwd\n");
  await until(terminal, /30 100\r\n[^]*T=xterm-256color\r\n[^]*\/\r\n/);
  terminal.resize(120, 40);
  terminal.write("stty size\n");
  await until(terminal, /40 120\r\n/);
  assert.throws(() => terminal.resize(0, 40), /columns must be/);
  const ended = once(terminal, "end");
  terminal.write("exit 3\n");
  assert.equal(await terminal.exited, 3);
  await ended;
  if (!terminal.closed) await once(terminal, "close");
  terminal.write("too late");
  await new Promise(resolve => setTimeout(resolve, 50));
  let all = 0;
  for await (const data of terminalOn(await openSession(vm, relay, "ip"), { command: "head -c 3000000 /dev/zero", cwd: "/" })) all += data.length;
  assert.equal(all, 3000000);
  // A page that is closed ends its program, and what was not asked for makes no trouble.
  const left = await open({ command: "echo pid=$$; exec sleep 60" });
  await until(left, /pid=\d+\r\n/);
  const pid = Number(/pid=(\d+)/.exec(left.text)[1]);
  left.destroy();
  await assert.rejects(left.exited, /connection to the VM ended/);
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(!alive(pid));
});
const alive = pid => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
