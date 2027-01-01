// A command or shell in a VM. The guest's end and the frames are described in
// rootfs/tdio.c (tdio exec).
import net from "node:net";
import { randomBytes } from "node:crypto";
import { offerCompose } from "./compose.mjs";
import { frame, frames, Session } from "./session.mjs";

const size = (columns, rows) => {
  const data = Buffer.alloc(4);
  data.writeUInt16LE(Math.min(columns || 80, 65535), 0);
  data.writeUInt16LE(Math.min(rows || 24, 65535), 2);
  return data;
};

// A program in the VM can use up all ports that Linux gives out by itself. This is just when somebody
// wants to look into the VM. So command gets its port from other ones, and for that moment only.
const withOwnPorts = command => `range=/proc/sys/net/ipv4/ip_local_port_range
exec 9>/run/tinydock-ports; flock 9
old=$(cat $range)
echo 1024 1279 >$range
${command} 9>&-
rc=$?
echo "$old" >$range
exec 9>&-
(exit $rc)`;

// Starts tdio exec in the VM. Resolves to a stream that takes frames. console: false if the
// command must fail when the VM's network is broken, see session.mjs.
export async function openSession(vm, relay, ip, { console = true } = {}) {
  if (!ip) throw new Error("the VM has no address in its network, so no command can reach it");
  const token = randomBytes(24).toString("hex");
  let { rc, output } = await vm.run(`${offerCompose}
tdio exec ${token}`);
  if (rc !== 0 && /Address in use/.test(output)) ({ rc, output } = await vm.run(withOwnPorts(`tdio exec ${token}`)));
  const port = Number(output.trim());
  if (rc !== 0 || !port) throw new Error(`cannot start a command in the VM: ${output.trim()}`);
  vm.ownPorts?.add(port);
  const rule = await relay.forwardLocal(ip, port);
  const socket = net.connect({ host: "127.0.0.1", port: rule.host_port, noDelay: true });
  socket.once("close", () => relay.unforward(rule.id));
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  socket.write(token);
  return new Session(vm, socket, { ip, port, token, console });
}

// Runs args, or a login shell without any, over a socket from openSession.
// Resolves to the exit code. input ends the command's input when it ends.
export function runSession(socket, { args = [], cwd = "", input, output = process.stdout, errors = process.stderr, tty = !!(input?.isTTY && output.isTTY), term = process.env.TERM }) {
  term ||= "dumb"; // from cron, CI and some editors. The VM refuses a message without any text.
  const text = [cwd, term, ...args].map(value => String(value) + "\0").join("");
  const problem = [cwd, term, ...args].some(value => String(value).includes("\0")) ? "an argument contains a NUL character"
    // rootfs/tdio.c has room for this many
    : Buffer.byteLength(text) > 65000 || args.length > 1000 ? "the command is too long: it can have 1000 arguments and 65000 bytes. Give the rest as input, for example to xargs" : undefined;
  if (problem) {
    socket.destroy();
    return Promise.reject(new Error(problem));
  }
  return new Promise((resolve, reject) => {
    let code;
    const send = (type, data) => !socket.writable || code !== undefined || socket.write(frame(type, data));
    const resize = () => send("W", size(output.columns, output.rows));
    const type = data => {
      let room = true;
      for (let i = 0; i < data.length; i += 65536) room = send("I", data.subarray(i, i + 65536));
      if (!room) { input.pause(); socket.once("drain", () => input.resume()); }
    };
    const end = () => send("E");
    const interrupt = () => send("K", Buffer.from([2]));
    send("S", Buffer.concat([Buffer.from([tty ? 1 : 0]), size(output.columns, output.rows), Buffer.from(text)]));
    if (tty) {
      input.setRawMode(true);
      output.on("resize", resize);
    } else process.on("SIGINT", interrupt);
    if (input) input.on("data", type).on("end", end).resume();
    else end();
    // One chunk can have many frames, and each of them can find its stream full.
    const full = new Set();
    const wait = to => {
      if (full.has(to)) return;
      full.add(to);
      socket.pause();
      to.once("drain", () => { full.delete(to); if (!full.size) socket.resume(); });
    };
    const read = frames((kind, data) => {
      if (kind === "X") { code = data.readInt32LE(0); socket.end(); }
      const to = { O: output, F: errors }[kind];
      if (to && !to.write(data)) wait(to);
    });
    socket.on("data", read);
    socket.once("error", () => {});
    socket.once("close", () => {
      if (tty) input.setRawMode(false);
      output.off("resize", resize);
      process.off("SIGINT", interrupt);
      input?.off("data", type).off("end", end).pause();
      if (code === undefined) reject(new Error("the connection to the VM ended")); else resolve(code);
    });
  });
}

// One argument with spaces is a line for the shell, as with ssh.
export const commandLine = args => args.length === 1 && /\s/.test(args[0]) ? ["sh", "-c", args[0]] : args;
