// Names are local references. They neither own nor copy guest data.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bounded, check, parseIndex, sha, validHash } from "./format.mjs";

const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const root = () => path.join(os.homedir(), ".tinydock", "aliases");

function file(name) {
  check(typeof name === "string" && validName.test(name), "Invalid alias name");
  const dir = root();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  check(!stat || stat.isDirectory(), "Unsafe alias directory");
  return path.join(dir, name + ".json");
}

function record(name) {
  const { dir, revision } = JSON.parse(bounded(file(name), 65536));
  check(typeof dir === "string" && path.isAbsolute(dir) && validHash(revision), "Invalid alias");
  return { name, dir, revision };
}

export function resolveAlias(name) {
  const entry = record(name);
  const index = bounded(path.join(entry.dir, "manifest.json"), 65536);
  check(sha(index) === entry.revision, `Snapshot changed for @${name}, expected ${entry.revision}`);
  return { ...entry, index, manifest: parseIndex(index) };
}

export async function alias(name, source) {
  const dest = file(name);
  check(typeof source === "string" && source && !source.startsWith("@") && !validHash(source) &&
    !source.includes("://"), "Expected a native snapshot directory");
  const dir = path.resolve(source);
  const index = bounded(path.join(dir, "manifest.json"), 65536);
  parseIndex(index);
  const revision = sha(index);
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root(), ".new-"));
  try {
    const draft = path.join(temp, "alias");
    fs.writeFileSync(draft, JSON.stringify({ dir, revision }), { mode: 0o600 });
    // Publish only a complete record, without replacing an existing name.
    try { fs.linkSync(draft, dest); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(`@${name} already points to ${record(name).revision}. Remove it before reassigning.`);
    }
    return { name, dir, revision };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export async function aliases() {
  const dir = root();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  check(stat.isDirectory(), "Unsafe alias directory");
  return fs.readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(f => record(f.slice(0, -5)));
}

export async function unalias(name) {
  const entry = record(name);
  fs.unlinkSync(file(name));
  return entry;
}
