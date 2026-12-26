// tinydock --detach: the same command in a process of its own, which goes on
// after this one has ended.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { say } from "./cli.mjs";

export const detached = !!process.env.TINYDOCK_DETACHED && !!process.send;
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
  if (detached) process.on("disconnect", () => { if (!ready) stop(); });
}

// Resolves to the exit code when the VM is ready, or has failed.
export function detach(args, name) {
  const dir = path.join(os.homedir(), ".tinydock", "logs"), file = path.join(dir, name.replace(/[^\w.-]/g, "_") + ".log");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = fs.openSync(file, "w", 0o600);
  const child = spawn(process.execPath, [process.argv[1], ...args.filter(arg => arg !== "--detach" && arg !== "-d")], {
    detached: true, windowsHide: true, stdio: ["ignore", log, log, "ipc"], env: { ...process.env, TINYDOCK_DETACHED: "1" },
  });
  fs.closeSync(log);
  return new Promise(resolve => {
    child.on("message", message => {
      if (message.say !== undefined) say(message.say);
      if (message.ready === undefined) return;
      if (message.ready) console.log(message.ready);
      child.disconnect();
      child.unref();
      resolve(0);
    });
    child.on("error", error => { say(`cannot start in the background: ${error.message}`); resolve(1); });
    child.on("exit", code => { say(`it stopped before it was ready. Its messages: ${file}`); resolve(code || 1); });
  });
}
