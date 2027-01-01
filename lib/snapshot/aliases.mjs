// Names are local references. They neither own nor copy guest data.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cachePath, cachedSnapshot } from "./cache.mjs";
import { openPacks } from "./pack-reader.mjs";
import { bounded, check, parseIndex, sha, snapshotIn, validHash } from "./format.mjs";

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
  check(fs.existsSync(file(name)), `There is no alias @${name}. See tinydock snapshot aliases`);
  let content;
  try { content = JSON.parse(bounded(file(name), 65536)); } catch { throw new Error(`The file of the alias @${name} is damaged. Remove it with tinydock snapshot unalias ${name}`); }
  const { kind, dir, revision } = content;
  check(validHash(revision), "Invalid alias revision");
  if (kind === "cache") return { name, kind, dir: cachePath(revision), revision };
  check(typeof dir === "string" && path.isAbsolute(dir), "Invalid alias directory");
  if (kind === "pack") return { name, kind, dir, revision };
  // Original native aliases have no kind field.
  check(kind === undefined, "Unknown alias kind");
  return { name, dir, revision };
}

// One that cannot be read does not hide the others, and can be removed.
function readable(name) {
  try { return record(name); } catch (error) {
    if (!fs.existsSync(file(name))) throw error;
    return { name, problem: error.message };
  }
}

export async function resolveAlias(name, signal) {
  const entry = record(name);
  if (entry.kind === "cache") {
    return { ...entry, ...await cachedSnapshot(entry.revision, signal) };
  }
  if (entry.kind === "pack") {
    return { ...entry, ...openPacks(entry.dir, entry.revision), packDigest: entry.revision };
  }
  const index = bounded(path.join(entry.dir, "manifest.json"), 65536);
  check(sha(index) === entry.revision, `Snapshot changed for @${name}, expected ${entry.revision}`);
  return { ...entry, index, manifest: parseIndex(index) };
}

async function target(source, packDigest) {
  if (validHash(source)) {
    check(packDigest === undefined, "A cached revision cannot also specify a pack digest");
    await cachedSnapshot(source);
    return { kind: "cache", revision: source };
  }
  check(typeof source === "string" && source && !source.startsWith("@") &&
    !source.includes("://"), "Expected a snapshot directory or cached revision");
  const dir = packDigest === undefined ? snapshotIn(path.resolve(source)) : path.resolve(source);
  if (packDigest !== undefined) {
    openPacks(dir, packDigest);
    return { kind: "pack", dir, revision: packDigest };
  }
  const index = bounded(path.join(dir, "manifest.json"), 65536);
  parseIndex(index);
  return { dir, revision: sha(index) };
}

export async function alias(name, source, { packDigest } = {}) {
  const dest = file(name);
  const entry = await target(source, packDigest);
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root(), ".new-"));
  try {
    const draft = path.join(temp, "alias");
    fs.writeFileSync(draft, JSON.stringify(entry), { mode: 0o600 });
    // Publish only a complete record, without replacing an existing name.
    try { fs.linkSync(draft, dest); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(`@${name} already points to ${record(name).revision}. Remove it before reassigning.`);
    }
    return { name, dir: entry.dir ?? cachePath(entry.revision), ...entry };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export async function aliases() {
  const dir = root();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  check(stat.isDirectory(), "Unsafe alias directory");
  return fs.readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(f => readable(f.slice(0, -5)));
}

export async function unalias(name) {
  const entry = readable(name);
  fs.unlinkSync(file(name));
  return entry;
}
