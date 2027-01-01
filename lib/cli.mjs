// What all commands share: messages, options and the address of the Docker API.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

// While a shell of the VM has the terminal, a new line does not go back to the left.
export const terminal = { raw: false };
const color = process.stderr.isTTY && !process.env.NO_COLOR;
export function say(message) {
  // Started with --detach: the command that waits for this one shows it. The log keeps it too.
  say.relay?.(String(message));
  const end = terminal.raw ? "\r\n" : "\n", name = color ? "\x1b[2m[tinydock]\x1b[0m " : "[tinydock] ";
  process.stderr.write((terminal.raw ? "\r" : "") + name + String(message).replace(/\n/g, end) + end);
}

// process.exit() drops what a pipe has not taken yet. This waits for its reader.
export async function exit(code) {
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write("", resolve))));
  process.exit(code);
}

// 2 for a wrong command line, 1 for everything else that fails.
export function usageError(message, command = "") {
  const name = "tinydock" + (command && " " + command);
  say.relay?.(message);
  console.error(`${name}: ${message}\nRun ${name} --help for the options.`);
  process.exit(2);
}

// The known word that word was probably meant to be.
export function closest(word, words) {
  let best, least = Math.min(3, Math.floor(word.length / 2) + 1);
  for (const other of words) {
    const row = Array.from({ length: other.length + 1 }, (_, i) => i);
    for (let i = 1; i <= word.length; i++) {
      let diagonal = row[0];
      row[0] = i;
      for (let j = 1; j <= other.length; j++) {
        const above = row[j];
        row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (word[i - 1] !== other[j - 1]));
        diagonal = above;
      }
    }
    if (row.at(-1) < least) { least = row.at(-1); best = other; }
  }
  return best;
}
export const didYouMean = (word, words) => { const other = closest(word, words); return other ? `. Did you mean ${other}?` : ""; };

export function parse({ command, args, options, help, allowPositionals = false }) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals, options: { ...options, help: { type: "boolean", short: "h" } } });
    if (values.help) { console.log(help); process.exit(0); }
    return { values, positionals };
  } catch (error) {
    const option = /^Unknown option '([^']*)'/.exec(error.message)?.[1], word = /^Unexpected argument '([^']*)'/.exec(error.message)?.[1];
    if (option) usageError(`unknown option ${option}${didYouMean(option, Object.keys(options).map(name => "--" + name))}`, command);
    if (word) usageError(`unknown argument ${word}`, command);
    // Node adds advice about positional arguments after the first sentence.
    usageError(error.message.split(/\. |\n/)[0], command);
  }
}

// A number of MiB, or with a unit: 2048, 512m, 2g.
export function mebibytes(text) {
  const [, number, unit] = /^(\d+(?:\.\d+)?)\s*(m|mb|mib|g|gb|gib)?$/i.exec(text) ?? [];
  const value = Number(number) * (/^g/i.test(unit) ? 1024 : 1);
  return Number.isInteger(value) ? value : NaN;
}

export function splitCommand(args, name) {
  const separator = args.indexOf("--");
  if (separator === -1) return { args };
  if (separator === args.length - 1) usageError("-- needs a command", name);
  return { args: args.slice(0, separator), command: args.slice(separator + 1) };
}

// How to set a variable, for the shells of this system.
export const setting = (name, value) => process.platform === "win32"
  ? `set ${name}=${value}   (PowerShell: $env:${name}="${value}")` : `export ${name}=${value}`;

export const onPath = (program, env = process.env) => (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)
  .some(dir => (process.platform === "win32" ? [".exe", ".cmd"] : [""]).some(end => existsSync(path.join(dir, program + end))));

export const DOCKER_HELP = "https://github.com/obegron/tinydock/blob/main/docs/docker.md#get-the-docker-command";
// Why COMMAND of -- COMMAND cannot run, before a VM starts for it.
export const commandProblem = ([program]) => /[\\/]/.test(program) ? existsSync(program) ? undefined : `there is no ${program}`
  : onPath(program) ? undefined : `cannot run ${program}: there is no such command on this computer${program === "docker" ? `. See ${DOCKER_HELP}` : ""}`;
