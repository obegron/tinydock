// Starts a VM for a Node.js program. It has a process of its own, so that the
// Docker API also answers while the program waits in execFileSync("docker", ...).
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { knownOptions } from "./options.mjs";

export async function start(options = {}) {
  knownOptions("start", options, ["docker", "mem", "disk", "diskSize", "share", "network", "jit", "port", "bind", "name", "dist", "log", "signal"]);
  const { signal, log, ...rest } = options;
  signal?.throwIfAborted();
  const child = fork(fileURLToPath(new URL("./start-vm.mjs", import.meta.url)), [], { execArgv: [], env: { ...process.env, TINYDOCK_START: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const calls = new Map(), closed = Promise.withResolvers();
  let next = 0, reason;

  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = next++;
      calls.set(id, { resolve, reject });
      child.send({ id, method, args }, error => { if (error) { calls.delete(id); reject(reason ?? new Error("the VM is closed")); } });
    });
  }
  child.on("message", message => {
    if (message.log !== undefined) { try { log?.(message.log); } catch {} return; }
    if (message.closed !== undefined) { if (message.closed) reason ??= new Error(message.closed); return; }
    const { resolve, reject } = calls.get(message.id) ?? {};
    calls.delete(message.id);
    if (message.error) {
      const { name, message: text, ...details } = message.error;
      reject?.(Object.assign(name === "TypeError" ? new TypeError(text) : new Error(text), details));
    } else resolve?.(message.result);
  });
  child.on("error", error => { reason ??= error; });
  child.once("exit", () => {
    signal?.removeEventListener("abort", abort);
    for (const { reject } of calls.values()) reject(reason ?? new Error("the VM ended"));
    calls.clear();
    closed.resolve(reason);
  });
  // Before it is ready, the child gives up. After, it closes the VM.
  function abort() { reason ??= signal.reason; if (child.connected) child.send({ method: "abort" }, () => {}); }
  signal?.addEventListener("abort", abort, { once: true });

  let info;
  try { info = await call("start", rest); } catch (error) {
    await closed.promise;
    throw signal?.aborted ? signal.reason : error;
  }
  let closing;
  const close = () => closing ??= (async () => {
    if (child.connected && child.exitCode === null) await call("close").catch(error => { if (child.exitCode === null) throw error; });
    await closed.promise;
  })();
  const methods = Object.fromEntries(["exec", "endpoint", "checkpoint", "reset", "pause", "resume"].map(name => [name, (...args) => call(name, ...args)]));
  return { ...info, ...methods, close, closed: closed.promise, [Symbol.asyncDispose]: close };
}
