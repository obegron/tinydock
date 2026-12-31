// A command or shell in a VM. The guest's end and the frames are described in
// rootfs/tdio.c (tdio exec).
import net from "node:net";
import { randomBytes } from "node:crypto";
import { offerCompose } from "./compose.mjs";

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

// Starts tdio exec in the VM. Resolves to a socket that takes frames.
export async function openSession(vm, relay, ip) {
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
  sayWhenLockedOut(vm, socket, { ip, port });
  return socket;
}

// This computer reaches the VM like any other on its network, so a firewall or other
// network settings in the VM can shut it out. The console still works then, and knows if
// anyone got in, and what is missing.
const LOCKED = `tinydock: the VM does not let this command in, perhaps because of a firewall rule in it.
Go back with tinydock reset, or start the VM again. To test such rules, first run
  tinydock exec "iptables -I INPUT -s 10.0.2.2 -j ACCEPT"
`;
const cutOff = (ip, what) => `tinydock: no answer comes from the VM, because ${what}.
Go back with tinydock reset, or start the VM again. To try such things, first let the VM
repair itself after some time, here 60 seconds:
  tinydock exec --detach "sleep 60; ip link set eth0 up; ip addr replace ${ip}/24 dev eth0; ip route replace default via 10.0.2.2"
`;
const MISSING = { down: () => "its network card eth0 is switched off", address: ip => `its eth0 no longer has the address ${ip}`, route: () => "it has no route to 10.0.2.2, where tinydock comes from" };
// Exit code 1: nobody got in. The output is the first thing that is missing.
const whyNot = (ip, port) => `netstat -tn | grep -q ":${port} .*ESTABLISHED" && exit
if ! ip link show dev eth0 | grep -q "[<,]UP[,>]"; then echo down
elif ! ip -4 -o addr show dev eth0 | grep -qF " ${ip}/"; then echo address
elif ! ip -4 route get 10.0.2.2 2>/dev/null | grep -q " dev eth0 "; then echo route
fi
exit 1`;
export function sayWhenLockedOut(vm, socket, { ip, port, patience = 4000 }) {
  const timer = setTimeout(async () => {
    if (socket.bytesRead) return;
    const { rc, output } = await vm.run(whyNot(ip, port)).catch(() => ({}));
    if (rc !== 1 || socket.bytesRead || socket.destroyed) return;
    const code = Buffer.alloc(4), missing = MISSING[output?.trim()];
    code.writeInt32LE(125);
    socket.push(frame("F", missing ? cutOff(ip, missing(ip)) : LOCKED));
    socket.push(frame("X", code));
    socket.push(null);
  }, patience).unref();
  socket.once("close", () => clearTimeout(timer));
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
