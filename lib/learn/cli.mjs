// tinydock learn: short lessons. Each step is a command that Enter runs. The
// machines of the lessons have names of their own, so others are never touched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parse, say, usageError } from "../cli.mjs";
import { freePort } from "../relay.mjs";
import { running } from "../registry.mjs";
import { lessons, WEB } from "./lessons.mjs";

const program = fileURLToPath(new URL("../../bin/tinydock.mjs", import.meta.url));
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = code => text => color ? `\x1b[${code}m${text}\x1b[0m` : text;
const bold = paint(1), dim = paint(2), green = paint(32), cyan = paint(36);
const MACHINES = [...new Set(lessons.flatMap(({ machines }) => machines))];

const file = () => path.join(os.homedir(), ".tinydock", "learn.json");
function finished() {
  try { return JSON.parse(fs.readFileSync(file(), "utf8")).done.filter(Number.isInteger); } catch { return []; }
}
function finish(number) {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file(), JSON.stringify({ done: [...new Set([...finished(), number])].sort((a, b) => a - b) }));
  } catch {} // the lesson was still learned
}
function list() {
  const done = finished();
  return lessons.map(({ title }, i) => `  ${done.includes(i + 1) ? green("✓") : " "} ${i + 1}  ${title}`).join("\n");
}

// Lines end between words, also on the narrow screen of a phone.
export function wrap(text, width = Math.min(process.stdout.columns || 100, 100)) {
  const lines = [""];
  for (const word of text.split(" ")) {
    if (lines.at(-1) && lines.at(-1).length + 1 + word.length > width) lines.push(word);
    else lines[lines.length - 1] += (lines.at(-1) && " ") + word;
  }
  return lines.join("\n");
}

// What somebody types instead of Enter: other quotes and spaces do not matter.
const plain = command => command.replace(/["']/g, "").replace(/\s+/g, " ").trim();
export const same = (typed, command) => plain(typed) === plain(command);

export async function main(args) {
  const { values, positionals } = parse({ command: "learn", args, allowPositionals: true, options: { play: { type: "boolean" }, list: { type: "boolean" } }, help: `usage: tinydock learn [NUMBER]   short lessons on real machines, beginning with the first new one
       tinydock learn --list     which there are, and which you have done

${lessons.map(({ title }, i) => `  ${i + 1}  ${title}`).join("\n")}

Each step shows a command. Enter runs it, and you can type others too: they run in the shell of
this computer. The machines have names that begin with learn, and stop at the end.

  --play        do not ask: run all commands of a lesson, or of all lessons` });
  if (positionals.length > 1) usageError("takes one number", "learn");
  const wanted = positionals[0] === undefined ? undefined : Number(positionals[0]);
  if (wanted !== undefined && !lessons[wanted - 1]) usageError(`there is no lesson ${positionals[0]}. They have the numbers 1 to ${lessons.length}`, "learn");
  if (values.list) { console.log(list()); return 0; }
  const play = values.play;
  if (!play && !process.stdin.isTTY) usageError("asks questions, so it needs a terminal. Without one, use --play", "learn");
  const others = (await running()).filter(({ name }) => MACHINES.includes(name));
  if (others.length) { say(`${others.map(({ name }) => name).join(", ")} runs already, perhaps from another tinydock learn. End it with tinydock stop ${others.map(({ name }) => name).join(" ")}`); return 1; }

  // The word tinydock in a command is this very program, also after npx.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-learn-")), windows = process.platform === "win32";
  if (windows) fs.writeFileSync(path.join(folder, "tinydock.cmd"), `@"${process.execPath}" "${program}" %*\r\n`);
  else fs.writeFileSync(path.join(folder, "tinydock"), `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env }, PATH = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
  env[PATH] = folder + path.delimiter + (env[PATH] ?? "");
  delete env.DOCKER_HOST;

  let child, stopped = false, reader;
  const interrupt = () => { if (!child) { stopped = true; reader?.close(); } }; // a command gets Ctrl-C itself
  process.on("SIGINT", interrupt);
  // The terminal was closed, or somebody ended it: the machines still have to stop.
  const end = () => { stopped = true; child?.kill(); reader?.close(); };
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, end);
  const start = (command, args, options) => new Promise(resolve => {
    child = spawn(command, args, { env, ...options });
    let output = "";
    child.stdout?.on("data", data => { output += data; });
    child.once("error", error => { child = undefined; resolve({ code: 1, output: error.message }); });
    child.once("close", code => { child = undefined; resolve({ code: code ?? 1, output }); });
  });
  const shell = command => start(command, [], { shell: true, stdio: [play ? "ignore" : "inherit", "inherit", "inherit"] });
  const vm = async (name, command) => {
    const { code, output } = await start(process.execPath, [program, "exec", "--vm", name, command], { stdio: ["ignore", "pipe", "ignore"] });
    return code === 0 ? output : undefined;
  };
  // Commands without --vm are for the machine that is named learn.
  const chooseMachine = async () => {
    const host = (await running()).find(({ name }) => name === "learn")?.dockerHost;
    if (host) env.DOCKER_HOST = host; else delete env.DOCKER_HOST;
  };
  // By way of Docker's API, tinydock downloads on this computer, which is faster than in the machine.
  const pull = async image => {
    await chooseMachine();
    try {
      const answer = await fetch(`${env.DOCKER_HOST.replace("tcp:", "http:")}/images/create?fromImage=${image.replace(":", "&tag=")}`, { method: "POST" });
      const last = (await answer.text()).trim().split("\n").at(-1), problem = answer.ok ? JSON.parse(last || "{}").error : last;
      if (problem) throw new Error(problem);
      return true;
    } catch (error) { say(`cannot download ${image}: ${error.message}`); return false; }
  };
  const prepared = async ({ vm: name, command, image }) => image ? pull(image) : await vm(name, command) !== undefined || (say("the lesson could not be prepared"), false);
  const ask = async question => {
    reader = createInterface({ input: process.stdin, output: process.stdout });
    const closed = new Promise(resolve => reader.once("close", () => resolve(undefined)));
    reader.once("SIGINT", interrupt);
    const answer = await Promise.race([reader.question(question).catch(() => undefined), closed]);
    reader.close();
    if (answer === undefined) stopped = true;
    return stopped ? "q" : answer.trim();
  };
  const port = String(await freePort()), fill = text => text.replaceAll("PORT", port);
  const show = text => console.log("\n" + wrap(fill(text)));

  // false: the lesson cannot go on
  async function lesson(number) {
    const { title, steps, machines, web, prepare } = lessons[number - 1];
    console.log(`\n${bold(`Lesson ${number}: ${title}`)}  ${dim(`${steps.length} steps`)}`);
    if (web) {
      if (await vm("learn", "docker inspect web") === undefined) {
        console.log("\n" + dim(wrap("A machine with a web server is being prepared. This takes some seconds.")));
        if (await vm("learn", "true") === undefined) {
          const { code } = await start(process.execPath, [program, "--detach", "--name", "learn", "--port", "0"], { stdio: ["ignore", "ignore", "inherit"] });
          if (code) return false;
        }
        if (!await pull("nginx:alpine")) return false;
        if (await vm("learn", fill(WEB)) === undefined) { say("the web server did not start. See: tinydock exec --vm learn docker ps -a"); return false; }
      }
    }
    if (prepare && !await prepared(prepare)) return stopped;
    for (const [i, step] of steps.entries()) {
      const command = fill(step.run);
      console.log("\n" + wrap(`${i + 1}/${steps.length}  ${fill(step.text)}`).replace(/^\S+/, dim));
      for (;;) {
        console.log(`\n  ${cyan(command)}\n`);
        const typed = play ? "" : await ask(dim("Press Enter to run it (q ends) > "));
        if (typed === "q" || stopped) { stopped = true; return true; }
        await chooseMachine();
        const { code } = await shell(typed || command);
        if (stopped) return true;
        const suggested = !typed || same(typed, command);
        if (suggested && !code === !step.fails && (!step.done || await step.done(vm))) break;
        if (!suggested && await step.done?.(vm)) break;
        if (play) { say(`this did not work: ${command}`); return false; }
        console.log("\n" + dim(wrap(suggested ? "That did not work. Try it again, or look around with commands of your own:" : "When you are ready to go on:")));
      }
      if (step.then && !await prepared(step.then)) return stopped;
      if (step.after) show(step.after);
    }
    if (!play) finish(number);
    console.log(green(`\n✓ Lesson ${number} is done.`));
    // Those that no later lesson needs
    await stop(machines.filter(name => !lessons.slice(number).some(({ machines }) => machines.includes(name))));
    return true;
  }
  async function stop(names = MACHINES) {
    const left = (await running()).filter(({ name }) => names.includes(name)).map(({ name }) => name);
    if (left.length) await start(process.execPath, [program, "stop", ...left], { stdio: "ignore" });
  }

  try {
    const done = finished();
    let number = wanted ?? (play ? 1 : lessons.findIndex((_, i) => !done.includes(i + 1)) + 1 || 1);
    if (!play) console.log(`${list()}\n\n${dim(wrap("You need not type the commands: Enter runs the one that is shown. You can type your own, too."))}`);
    for (;;) {
      if (!await lesson(number)) return 1;
      if (stopped || (play && wanted !== undefined)) break;
      if (number === lessons.length) {
        console.log(`\nThat was the last lesson. ${bold("tinydock --help")} shows all commands, and ${bold("tinydock guide")} explains them.\nIf you started with npx, put npx before each tinydock in a terminal of your own.`);
        break;
      }
      number++;
      if (!play && await ask(`\nNext: ${lessons[number - 1].title}. ${dim("Enter goes on, q ends > ")}`) === "q") break;
    }
    if (!play && finished().length < lessons.length) console.log(`\nGo on another time with ${bold("tinydock learn")}.`);
    return 0;
  } finally {
    await stop();
    process.off("SIGINT", interrupt);
    for (const signal of ["SIGTERM", "SIGHUP"]) process.off(signal, end);
    fs.rmSync(folder, { recursive: true, force: true });
  }
}
