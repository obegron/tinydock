// A terminal in a VM that runs already, for programs that show one themselves, such as
// a web page with xterm.js. tinydock exec does the same for the terminal it runs in.
import { Duplex, PassThrough } from "node:stream";
import { commandLine, runSession } from "./exec.mjs";
import { choose, request, running } from "./registry.mjs";

const OPTIONS = ["vm", "command", "cwd", "columns", "rows", "term"];
const checked = (name, value) => {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new TypeError(`${name} must be a whole number from 1 to 65535`);
  return value;
};

export async function openTerminal(options = {}) {
  const unknown = Object.keys(options).find(name => !OPTIONS.includes(name));
  if (unknown) throw new TypeError(`openTerminal has no option ${unknown}. It has ${OPTIONS.join(", ")}`);
  const { vm: wanted, command = [], cwd, columns = 80, rows = 24, term } = options;
  checked("columns", columns);
  checked("rows", rows);
  const { entry, vm } = choose(await running(), wanted);
  return terminalOn(await request(entry, `/exec?vm=${vm}`, { method: "POST", upgrade: true }), { command, cwd, columns, rows, term });
}

// socket: from openSession
export function terminalOn(socket, { command = [], cwd = "/root", columns = 80, rows = 24, term = "xterm-256color" } = {}) {
  const input = Object.assign(new PassThrough(), { setRawMode() {} }), output = Object.assign(new PassThrough(), { columns, rows });
  const args = commandLine(typeof command === "string" ? [command] : command);
  const exited = runSession(socket, { args, cwd, input, output, errors: output, tty: true, term });
  const terminal = new Duplex({
    read() { output.resume(); },
    write(chunk, encoding, done) { input.write(chunk, encoding, done); },
    final(done) { input.end(done); },
    destroy(error, done) { socket.destroy(); done(error); },
  });
  output.on("data", data => { if (!terminal.push(data)) output.pause(); }).on("end", () => terminal.push(null));
  // A key that comes after the end is no error: its sender could not know.
  terminal.once("end", () => terminal.destroy());
  // Who only reads the stream sees its end, and need not look at exited.
  exited.catch(() => {}).then(() => { output.end(); input.resume(); });
  return Object.assign(terminal, { exited, resize(columns, rows) {
    Object.assign(output, { columns: checked("columns", columns), rows: checked("rows", rows) });
    output.emit("resize");
  } });
}
