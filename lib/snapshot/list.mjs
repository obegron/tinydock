// Snapshots can be in any folder. A save leaves a note of where it was, so
// that tinydock snapshot list can find them. The note is no part of the snapshot.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOCHS, distOptions, IMAGE, localDist } from "../dist.mjs";
import { compatibility } from "./format.mjs";
import { aliases } from "./aliases.mjs";

const root = () => path.join(os.homedir(), ".tinydock", "snapshots");
const { version } = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url)));

// Written into a snapshot. The hashes beside it decide what fits; this is for people.
export function madeWith(dist, env = process.env) {
  const { cacheBase, version: image } = distOptions();
  return { tinydock: version, emulator: env.TINYDOCK_BOCHS_DIR ? "local build" : BOCHS.version,
    image: path.resolve(dist) === path.join(cacheBase, image) ? IMAGE.version : "local build" };
}

export function remember(dir) {
  try {
    fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root(), createHash("sha256").update(dir).digest("hex").slice(0, 16) + ".json"), JSON.stringify({ dir }), { mode: 0o600 });
  } catch {} // The snapshot is there, only the list does not know it.
}

const NEEDS = { node: ({ node }) => `Node.js ${node.replace(/^v/, "")}`, platform: ({ platform }) => platform, arch: ({ arch }) => arch, format: () => "another tinydock",
  emulator: ({ made }) => `emulator ${made?.emulator ?? "of an older tinydock"}`, image: ({ made }) => `VM image ${made?.image ?? "of an older tinydock"}` };
// What a snapshot needs that is not here, in words.
export const missing = (manifest, here) => Object.keys(NEEDS).filter(key => key in here && manifest[key] !== here[key]).map(key => NEEDS[key](manifest));

function size(dir) {
  let bytes = 0;
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const stat = fs.lstatSync(path.join(dir, name));
    // A disk is a file with holes.
    if (stat.isFile()) bytes += stat.blocks === undefined ? stat.size : Math.min(stat.size, stat.blocks * 512);
  }
  return bytes;
}

// A given folder is a snapshot, or has some in it.
function within(folder) {
  const dir = path.resolve(folder), has = dir => fs.existsSync(path.join(dir, "manifest.json"));
  if (has(dir)) return [dir];
  let inside = [];
  try { inside = fs.readdirSync(dir).map(name => path.join(dir, name)).filter(has); } catch {}
  if (!inside.length) throw new Error(`there is no snapshot in ${dir}`);
  return inside;
}

// Those that were saved here, those with a name, and those in the given folders.
export async function list({ dist, folders = [] } = {}) {
  let here;
  try { here = compatibility(localDist({ ...distOptions(), explicit: dist ?? process.env.TINYDOCK_DIST })); } catch {} // Nothing downloaded yet
  const dirs = new Map(folders.flatMap(within).map(dir => [dir, undefined]));
  const given = new Set(dirs.keys());
  let notes = [];
  try { notes = fs.readdirSync(root()).filter(name => name.endsWith(".json")).map(name => path.join(root(), name)); } catch {}
  for (const note of notes) {
    try {
      const { dir } = JSON.parse(fs.readFileSync(note, "utf8"));
      if (fs.existsSync(path.join(dir, "manifest.json"))) dirs.set(dir); else fs.rmSync(note, { force: true });
    } catch {}
  }
  for (const { name, dir } of await aliases().catch(() => [])) if (dir) dirs.set(dir, "@" + name);
  const found = [];
  for (const [dir, name] of dirs) {
    try {
      const file = path.join(dir, "manifest.json"), manifest = JSON.parse(fs.readFileSync(file, "utf8")), { title, made, node, docker, mem } = manifest;
      const needs = here ? missing(manifest, here) : undefined;
      found.push({ dir, name, title, docker, mem, bytes: size(dir), saved: fs.statSync(file).mtime.toISOString(), made: { ...made, node: node.replace(/^v/, "") }, works: needs && !needs.length, needs });
    } catch (error) {
      if (given.has(dir)) throw new Error(`cannot read the snapshot in ${dir}`, { cause: error });
    }
  }
  return found.sort((a, b) => a.saved < b.saved ? 1 : -1);
}
