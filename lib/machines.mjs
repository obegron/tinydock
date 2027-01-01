// VMs and clusters that keep their data on a disk can be started again. A
// start leaves a note of how, for tinydock ui. The note is no part of the data.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = () => path.join(os.homedir(), ".tinydock", "machines");
const note = disk => path.join(root(), createHash("sha256").update(disk).digest("hex").slice(0, 16) + ".json");

// What a start can also have, and the form of tinydock ui does not show
const MORE = ["dist", "disk-size", "mock", "ingress-port", "port-range", "dns", "dns-search", "resolv-conf", "relay-env", "disk-driver", "disk-readonly", "no-fast-pull", "no-autoforward"];
const FILES = ["dist", "mock", "resolv-conf"];
// options: of the command line, as parseArgs() gives them
export const moreOf = options => Object.fromEntries(MORE.filter(name => options[name] !== undefined && options[name] !== false)
  .map(name => [name, FILES.includes(name) ? path.resolve(options[name]) : options[name]]));
export const moreArgs = more => MORE.flatMap(name => [more[name] ?? []].flat().map(value => value === true ? `--${name}` : `--${name}=${value}`));

// machine: { type: "vm" | "docker" | "k3s", name, disk, mem, share, network, port, bind, nodes, docker, jit, more: see moreOf }
export function rememberMachine(machine) {
  try {
    fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(note(machine.disk), JSON.stringify({ ...machine, used: new Date().toISOString() }), { mode: 0o600 });
  } catch {} // It runs, only the list does not know it later.
}
export function forgetMachine(disk) { fs.rmSync(note(disk), { force: true }); }

function used(file) {
  const stat = fs.statSync(file);
  if (stat.isDirectory()) return fs.readdirSync(file).reduce((sum, name) => sum + used(path.join(file, name)), 0);
  return stat.blocks === undefined ? stat.size : Math.min(stat.size, stat.blocks * 512); // a file with holes
}

// Those whose disk is still there, last used first.
export function machines() {
  let files = [];
  try { files = fs.readdirSync(root()).filter(name => name.endsWith(".json")); } catch {}
  return files.flatMap(name => {
    const file = path.join(root(), name);
    try {
      const machine = JSON.parse(fs.readFileSync(file, "utf8"));
      return [{ ...machine, bytes: used(machine.disk) }];
    } catch (error) {
      if (error.code === "ENOENT") fs.rmSync(file, { force: true });
      return [];
    }
  }).sort((a, b) => a.used < b.used ? 1 : -1);
}
