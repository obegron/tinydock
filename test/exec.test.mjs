import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { commandLine, openSession, runSession, sayWhenLockedOut } from "../lib/exec.mjs";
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

test("a command that a firewall in the VM keeps out says so", async t => {
  const server = net.createServer(socket => t.after(() => socket.destroy())).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const run = async (rc, output = "") => {
    const socket = net.connect(server.address().port, "127.0.0.1"), errors = new PassThrough();
    t.after(() => socket.destroy());
    await once(socket, "connect");
    sayWhenLockedOut({ run: async () => ({ rc, output }) }, socket, { ip: "10.0.2.16", port: 4711, patience: 20 });
    const code = await Promise.race([runSession(socket, { args: ["true"], errors, output: new PassThrough() }), new Promise(resolve => setTimeout(resolve, 200, "still runs"))]);
    return [code, String(errors.read() ?? "")];
  };
  const [code, text] = await run(1);
  assert.equal(code, 125);
  assert.match(text, /firewall[^]*tinydock reset/);
  for (const [missing, reason] of [["down", /eth0 is switched off/], ["address", /no longer has the address 10\.0\.2\.16/], ["route", /no route to 10\.0\.2\.2/]]) {
    const [code, text] = await run(1, missing + "\n");
    assert.equal(code, 125);
    assert.match(text, reason);
    assert.match(text, /tinydock reset[^]*--detach "sleep 60;.* 10\.0\.2\.16\/24 /);
    assert.doesNotMatch(text, /firewall/);
  }
  assert.deepEqual(await run(0), ["still runs", ""]); // only slow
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
