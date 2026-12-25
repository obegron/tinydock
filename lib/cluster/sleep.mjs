// A cluster with disks that sleeps: the memory of its VMs, in DIR/asleep. It
// belongs to the exact state of the disks, so it is used at most once, and
// only for disks that nothing has written to since.
import { hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compatibility } from "../snapshot/format.mjs";

const DAY = 86400000;
// k3s renews its certificates, which last a year, only when it starts. So
// Kubernetes has to start now and then.
const maxAge = 180 * DAY;

const folder = dir => path.join(dir, "asleep");
export const memoryOf = (dir, number) => path.join(dir, String(number));

function syncFolder(dir) {
  if (process.platform === "win32") return; // cannot open folders
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Linux writes to the superblock, 1 KiB at 1024, whenever it mounts the disk.
// The time also shows other changes, and copies, which may not be complete.
export function fingerprint({ fd }) {
  const superblock = Buffer.alloc(1024), { size, mtimeNs } = fs.fstatSync(fd, { bigint: true });
  fs.readSync(fd, superblock, 0, superblock.length, 1024);
  return `${size}-${mtimeNs}-${hash("sha256", superblock)}`;
}

// version: of Kubernetes, if the cluster has it. shareDir: containers can use its files.
export const sleepKey = ({ dist, mem, version, shareDir }) => JSON.stringify({ ...compatibility(dist), mem, version, shareDir });

// What a copy of a sleeping cluster needs to know, or undefined if it does not sleep.
export function sleeping(dir) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(path.join(folder(dir), "cluster.json"), "utf8")); } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Error(`the saved memory in ${dir} is damaged`);
  }
  const { mem, shareDir } = JSON.parse(saved.key);
  return { dir: folder(dir), nodes: saved.disks.length, mem, shareDir };
}

// Why a cluster that slept has to boot, or null if it can wake up. Undefined: it did not sleep.
export function whyBoot(dir, { key, disks, k3s, now = Date.now() }) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(path.join(folder(dir), "cluster.json"), "utf8")); } catch (error) {
    return error.code === "ENOENT" ? undefined : "its saved memory is damaged";
  }
  if (saved.key !== key) return "tinydock, its settings or Node.js have changed";
  if (saved.disks?.length !== disks.length) return "the number of VMs has changed";
  if (disks.some((disk, n) => fingerprint(disk) !== saved.disks[n])) return "its disks have changed";
  if (k3s && !(now - saved.booted < maxAge && now >= saved.booted)) return "Kubernetes has to renew its certificates";
  return null;
}

// Takes the memory out of use before a VM can write to its disk. If tinydock
// ends without warning after this, the next start boots.
export function takeMemory(dir) {
  const { booted } = JSON.parse(fs.readFileSync(path.join(folder(dir), "cluster.json"), "utf8")), taken = path.join(dir, "waking");
  fs.rmSync(taken, { recursive: true, force: true });
  fs.renameSync(folder(dir), taken);
  syncFolder(dir);
  return { dir: taken, booted };
}

export function forget(dir) {
  for (const name of ["asleep", "waking", "partial"]) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}

// save(dir) writes the memory of all VMs and ends them. Only then are the disks final.
export async function keepMemory(dir, { key, disks, booted }, save) {
  const partial = path.join(dir, "partial");
  forget(dir);
  fs.mkdirSync(partial, { mode: 0o700 });
  try {
    await save(partial);
    for (const { fd } of disks) fs.fsyncSync(fd);
    fs.writeFileSync(path.join(partial, "cluster.json"), JSON.stringify({ key, booted, disks: disks.map(fingerprint) }), { mode: 0o600 });
    fs.renameSync(partial, folder(dir));
    syncFolder(dir);
  } catch (error) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}
