// A command or shell in a VM. The guest's end and the frames are described in
// rootfs/tdio.c (tdio exec).
import net from "node:net";
import { randomBytes } from "node:crypto";

export function frame(type, data = Buffer.alloc(0)) {
  data = Buffer.from(data);
  const head = Buffer.alloc(5);
  head.write(type, "latin1");
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
}

export function frames(onFrame) {
  let rest = Buffer.alloc(0);
  return chunk => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 5) {
      const end = 5 + rest.readUInt32LE(1);
      if (rest.length < end) return;
      onFrame(String.fromCharCode(rest[0]), rest.subarray(5, end));
      rest = rest.subarray(end);
    }
  };
}

const size = (columns, rows) => {
  const data = Buffer.alloc(4);
  data.writeUInt16LE(Math.min(columns || 80, 65535), 0);
  data.writeUInt16LE(Math.min(rows || 24, 65535), 2);
  return data;
};

// Starts tdio exec in the VM. Resolves to a socket that takes frames.
export async function openSession(vm, relay, ip) {
  const token = randomBytes(24).toString("hex");
  const { rc, output } = await vm.run(`tdio exec ${token}`), port = Number(output.trim());
  if (rc !== 0 || !port) throw new Error(`cannot start a command in the VM: ${output.trim()}`);
  vm.ownPorts?.add(port);
  const rule = await relay.forwardLocal(ip, port);
  const socket = net.connect({ host: "127.0.0.1", port: rule.host_port, noDelay: true });
  socket.once("close", () => relay.unforward(rule.id));
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  socket.write(token);
  return socket;
}

// Runs args, or a login shell without any, over a socket from openSession.
// Resolves to the exit code. input ends the command's input when it ends.
export function runSession(socket, { args = [], cwd = "", input, output = process.stdout, errors = process.stderr, tty = !!(input?.isTTY && output.isTTY), term = process.env.TERM }) {
  term ||= "dumb"; // from cron, CI and some editors. The VM refuses a message without any text.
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
    const text = [cwd, term, ...args].map(value => String(value) + "\0").join("");
    if ([cwd, term, ...args].some(value => String(value).includes("\0"))) throw new Error("an argument contains a NUL character");
    if (Buffer.byteLength(text) > 65000) throw new Error("the command is too long");
    send("S", Buffer.concat([Buffer.from([tty ? 1 : 0]), size(output.columns, output.rows), Buffer.from(text)]));
    if (tty) {
      input.setRawMode(true);
      output.on("resize", resize);
    } else process.on("SIGINT", interrupt);
    if (input) input.on("data", type).on("end", end).resume();
    else end();
    const read = frames((kind, data) => {
      if (kind === "X") { code = data.readInt32LE(0); socket.end(); }
      const to = { O: output, F: errors }[kind];
      if (to && !to.write(data)) { socket.pause(); to.once("drain", () => socket.resume()); }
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
