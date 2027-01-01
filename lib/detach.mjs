// tinydock --detach: the same command in a process of its own, which goes on
// after this one has ended. tinydock ui starts everything this way.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { say } from "./cli.mjs";
import { running } from "./registry.mjs";

export const detached = !!process.env.TINYDOCK_DETACHED && !!process.send;
// The last is a closed terminal, or a closed connection to another computer.
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// Goes on when whoever started it ends before it is ready.
const persistent = process.env.TINYDOCK_DETACHED === "persistent";
delete process.env.TINYDOCK_DETACHED;

let ready = false;
if (detached) say.relay = text => { if (!ready && process.connected) process.send({ say: text }, () => {}); };
// In the detached process: what it printed on stdout, once it is ready.
export function detachedReady(output) {
  if (!detached || !process.connected) return;
  ready = true;
  process.send({ ready: output });
}
// Whoever started it gave up before it was ready.
export function onAbandoned(stop) {
  if (!detached) return;
  process.on("disconnect", () => { if (!ready && !persistent) stop(); });
  if (persistent) process.on("message", message => { if (message === "cancel" && !ready) stop(); });
}

const program = fileURLToPath(new URL("../bin/tinydock.mjs", import.meta.url));
// Resolves to { code, output, log } when the VM is ready, or has failed.
// cancel() of the promise gives it up before that.
export function launch(args, name, { onSay = () => {}, env = {}, cwd, persistent: goesOn = false, script = program } = {}) {
  const dir = path.join(os.homedir(), ".tinydock", "logs"), log = path.join(dir, name.replace(/[^\w.-]/g, "_") + ".log");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(log, "w", 0o600);
  const child = spawn(process.execPath, [script, ...args], {
    cwd, detached: true, windowsHide: true, stdio: ["ignore", fd, fd, "ipc"], env: { ...process.env, ...env, TINYDOCK_DETACHED: goesOn ? "persistent" : "1" },
  });
  fs.closeSync(fd);
  const promise = new Promise(resolve => {
    child.on("message", message => {
      if (message.say !== undefined) onSay(message.say);
      if (message.ready === undefined) return;
      child.removeAllListeners("exit");
      child.disconnect();
      child.unref();
      resolve({ code: 0, output: message.ready, log });
    });
    child.on("error", error => { onSay(`cannot start in the background: ${error.message}`); resolve({ code: 1, log }); });
    child.on("exit", code => resolve({ code: code || 1, log }));
  });
  return Object.assign(promise, { cancel: () => { if (!child.connected) return; if (goesOn) child.send("cancel", () => {}); else child.disconnect(); } });
}

export async function detach(args, name) {
  // Its log would be gone. A name that is not given can also be of one that ended.
  if ((await running()).some(entry => entry.name === name)) { say(`a VM with the name ${name} is already running. See tinydock list`); return 1; }
  const { code, output, log } = await launch(args.filter(arg => arg !== "--detach" && arg !== "-d"), name, { onSay: say, script: process.argv[1] });
  if (output) console.log(output);
  if (code) say(`it stopped before it was ready. Its messages: ${log}`);
  return code;
}
