// Locate the VM image (kernel, cfg, 9p rootfs) and the emulator.
//
// Image order: --dist DIR if given; else a local build in <package>/dist;
// else the bundle of the release in IMAGE, downloaded once into
// ~/.cache/tinydock/dist/<version> and verified against IMAGE.sha256.
// Emulator (resolveBochs): TINYDOCK_BOCHS_DIR, or the pinned tinydock-bochs
// release below, downloaded once into ~/.cache/tinydock/bochs/<version> and
// checked against BOCHS.sha256.
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const IMAGE_FILES = ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head"];
// All files that a VM starts from, with the many of its root file system
export const imageFiles = dir => [...IMAGE_FILES, ...fs.readdirSync(path.join(dir, "rootfs/files")).sort().map(name => "rootfs/files/" + name)];
// What an interrupted download left behind, an hour ago or more.
function removeOld(dir) {
  const base = path.basename(dir) + ".part-";
  for (const name of fs.readdirSync(path.dirname(dir))) {
    const file = path.join(path.dirname(dir), name);
    if (name.startsWith(base) && Date.now() - fs.statSync(file).mtimeMs > 3600000) fs.rmSync(file, { recursive: true, force: true });
  }
}
export const RELEASE_URL = "https://github.com/obegron/tinydock/releases/download";

// The release whose VM image this version uses. Snapshots need the exact image,
// and two builds of the same files differ, so a release that does not change the
// image keeps the last one. inputs is the hash of what it is built from; a test
// fails when they change. Then set version to the coming release, and inputs to
// the hash that the test shows, and take sha256 away: the release that builds an
// image cannot know it yet. The next one has it again, and a test asks for it.
export const IMAGE = { version: "0.36.0", inputs: "45c547d44afcc49c9e2c022113a76af93a673ff06d07c44254e970476dd1abe8",
  sha256: "16b343858d776ba8a50556c2700c6e9b61a1bee2c897941655f3e436165ec491" };

// Guest RAM in MiB. The emulator's wasm32 heap holds up to 4 GiB and needs
// part of it for itself and the root filesystem's files. A larger guest keeps
// HEAP_GUEST_MEM in the heap; the emulator moves RAM not in use to memory
// outside it. Snapshots save only the heap.
export const MAX_GUEST_MEM = 8192;
export const HEAP_GUEST_MEM = 3072;

export const BOCHS = {
  version: "0.25.0",
  sha256: "0b46684f78f7f1dbabee4a8ed27f224a1312800c6b472aac757daa708aa1b25c",
  url: "https://github.com/obegron/tinydock-bochs/releases/download",
};
export const BOCHS_FILES = ["bochs.js", "bochs.wasm", "BIOS-bochs-latest", "VGABIOS-lgpl-latest", "tdboot.img"];

// JSLinux was removed. Fail loudly instead of silently ignoring an old setting.
export function checkEmulator(env = process.env) {
  if (env.TINYDOCK_EMULATOR && env.TINYDOCK_EMULATOR !== "bochs") {
    throw new Error(`TINYDOCK_EMULATOR=${env.TINYDOCK_EMULATOR} is not supported: tinydock only runs on Bochs. Unset it.`);
  }
}

const hasAll = (dir, files) => files.every((f) => fs.existsSync(path.join(dir, f)));

export function distOptions() {
  const packageRoot = path.resolve(import.meta.dirname, "..");
  return { packageRoot, version: IMAGE.version, cacheBase: path.join(os.homedir(), ".cache", "tinydock", "dist") };
}

// Snapshot commands use this lookup offline. Never select an image from an
// arbitrary working directory or silently substitute another release.
export function localDist({ explicit, packageRoot, version, cacheBase }) {
  if (explicit) return path.resolve(explicit);
  const build = path.join(packageRoot, "dist");
  return hasAll(build, IMAGE_FILES) ? build : path.join(cacheBase, version);
}

export async function resolveDist(options) {
  const { explicit, version, say, log } = options;
  const dir = localDist(options);
  if (!hasAll(dir, IMAGE_FILES)) {
    if (explicit) throw new Error(`${dir} has no tinydock image (need ${IMAGE_FILES.join(", ")})`);
    await downloadImage({ dir, version, say, log });
  }
  log?.(`VM image: ${dir}`);
  return dir;
}

// Offline lookup, for snapshot commands: TINYDOCK_BOCHS_DIR, else the pinned
// release's cache directory (resolveBochs downloads it).
export function localBochs(env = process.env,
  cacheBase = path.join(os.homedir(), ".cache", "tinydock", "bochs")) {
  return env.TINYDOCK_BOCHS_DIR ? path.resolve(env.TINYDOCK_BOCHS_DIR) : path.join(cacheBase, BOCHS.version);
}

// On unless --no-jit or TINYDOCK_JIT=0 turns it off. bochsDir: a local build of the
// emulator can be without it, which only matters to somebody who asks for it.
export const jitOption = (value, bochsDir) => value ?? (process.env.TINYDOCK_JIT ? process.env.TINYDOCK_JIT !== "0"
  : !bochsDir || fs.existsSync(path.join(bochsDir, "jit", "driver.cjs")));
// Of a command line, where --jit is only there for old scripts.
export const jitFlag = ({ jit, "no-jit": off }) => off ? false : jit;

// The translator that a tinydock-bochs build comes with.
export function jitDriver(bochsDir) {
  const file = path.join(bochsDir, "jit", "driver.cjs");
  if (!fs.existsSync(file)) throw new Error(`The emulator in ${bochsDir} has no JIT. Use a newer tinydock-bochs build, or --no-jit`);
  return file;
}

// Lets VMs of this process share the code they translate: V8 compiles it once,
// and a VM that starts later finds it ready. One store for each driver, as another
// build makes other code. A new port for each VM, or undefined if the build has
// no store (before 0.11).
const stores = new Map();
export function jitPort(driver) {
  if (!stores.has(driver)) stores.set(driver, createRequire(import.meta.url)(driver).store?.());
  return stores.get(driver)?.port();
}

// The tinydock-bochs build directory: TINYDOCK_BOCHS_DIR, else the pinned
// release in the cache, downloaded and verified on first use.
export async function resolveBochs({ say, log, env = process.env,
  cacheBase = path.join(os.homedir(), ".cache", "tinydock", "bochs"), release = BOCHS } = {}) {
  if (env.TINYDOCK_BOCHS_DIR) {
    const dir = path.resolve(env.TINYDOCK_BOCHS_DIR);
    if (!hasAll(dir, BOCHS_FILES)) throw new Error(`${dir} has no tinydock-bochs build (need ${BOCHS_FILES.join(", ")})`);
    log?.(`emulator: ${dir} (TINYDOCK_BOCHS_DIR)`);
    return dir;
  }
  const dir = path.join(cacheBase, release.version);
  if (hasAll(dir, BOCHS_FILES)) { log?.(`emulator: ${dir}`); return dir; }
  const name = `tinydock-bochs-${release.version}.tar.zst`;
  const url = `${release.url}/v${release.version}/${name}`;
  if (!zlib.createZstdDecompress) throw new Error("Node.js >= 22.15 is needed to unpack the emulator (zstd)");
  say?.(`downloading emulator tinydock-bochs ${release.version}, once`);
  log?.(`GET ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const have = crypto.createHash("sha256").update(data).digest("hex");
  if (have !== release.sha256) throw new Error(`emulator checksum mismatch (got ${have}, want ${release.sha256})`);
  fs.mkdirSync(cacheBase, { recursive: true });
  removeOld(dir);
  const tmpDir = fs.mkdtempSync(`${dir}.part-`);
  try {
    await pipeline(async function* () { yield data; }, zlib.createZstdDecompress(), (src) => untar(src, tmpDir));
    const out = path.join(tmpDir, "tinydock-bochs");
    if (!hasAll(out, BOCHS_FILES)) throw new Error("downloaded emulator is incomplete");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(out, dir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return dir;
}

async function downloadImage({ dir, version, say, log }) {
  if (!zlib.createZstdDecompress) throw new Error("Node.js >= 22.15 is needed to unpack the image (zstd)");
  const own = process.env.TINYDOCK_RELEASE_URL, base = own || `${RELEASE_URL}/v${version}`;
  const name = `tinydock-dist-${version}.tar.zst`;
  // Another source can have another image.
  let want = !own && version === IMAGE.version ? IMAGE.sha256 : undefined;
  if (!want) {
    log?.(`no VM image in ${dir}; GET ${base}/${name}.sha256`);
    const sumRes = await fetch(`${base}/${name}.sha256`);
    if (!sumRes.ok) {
      throw new Error(`no prebuilt image for v${version} (${base}/${name}.sha256: HTTP ${sumRes.status}); ` +
        "build one with ./build.sh or pass --dist");
    }
    want = (await sumRes.text()).trim().split(/\s+/)[0].toLowerCase();
  }

  log?.(`GET ${base}/${name}`);
  const res = await fetch(`${base}/${name}`);
  if (!res.ok) throw new Error(`${base}/${name}: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  say?.(`downloading VM image v${version}${total ? ` (${(total / 1e6).toFixed(0)} MB)` : ""}, once`);

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  removeOld(dir);
  const tmpDir = fs.mkdtempSync(`${dir}.part-`);
  const tmpFile = path.join(tmpDir, name);
  try {
    const hash = crypto.createHash("sha256");
    let got = 0, lastPct = -1;
    await pipeline(res.body, async function* (src) {
      for await (const chunk of src) {
        hash.update(chunk);
        got += chunk.length;
        const pct = total ? Math.floor((got / total) * 10) * 10 : -1;
        if (pct > lastPct && pct >= 0) { lastPct = pct; if (pct % 20 === 0) say?.(`  ${pct}%`); }
        yield chunk;
      }
    }, fs.createWriteStream(tmpFile));
    const have = hash.digest("hex");
    if (have !== want) throw new Error(`image checksum mismatch (got ${have}, want ${want})`);

    const out = path.join(tmpDir, "image");
    fs.mkdirSync(out);
    await pipeline(fs.createReadStream(tmpFile), zlib.createZstdDecompress(), (src) => untar(src, out));
    fs.rmSync(tmpFile);
    if (!hasAll(out, IMAGE_FILES)) throw new Error("downloaded image is incomplete");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(out, dir);
    say?.(`image unpacked to ${dir}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Minimal ustar reader: regular files and directories only, paths kept inside `dest`.
async function untar(src, dest) {
  const root = path.resolve(dest);
  let buf = Buffer.alloc(0);
  let fd = null, left = 0, pad = 0;
  const target = (name) => {
    const p = path.resolve(root, name);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error(`bad path in image: ${name}`);
    return p;
  };
  const str = (b, off, len) => { const s = b.subarray(off, off + len); const z = s.indexOf(0); return s.subarray(0, z < 0 ? len : z).toString("utf8"); };

  for await (const chunk of src) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (left > 0) {
        const n = Math.min(left, buf.length);
        if (n === 0) break;
        fs.writeSync(fd, buf, 0, n);
        buf = buf.subarray(n);
        left -= n;
        if (left > 0) break;
        fs.closeSync(fd); fd = null;
      }
      if (pad > 0) {
        const n = Math.min(pad, buf.length);
        buf = buf.subarray(n);
        pad -= n;
        if (pad > 0) break;
      }
      if (buf.length < 512) break;
      const h = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (h.every((b) => b === 0)) continue; // end-of-archive blocks
      const prefix = str(h, 345, 155);
      const name = (prefix ? prefix + "/" : "") + str(h, 0, 100);
      const size = parseInt(str(h, 124, 12).trim() || "0", 8);
      const type = String.fromCharCode(h[156] || 48);
      const mode = parseInt(str(h, 100, 8).trim() || "644", 8) & 0o755;
      const dataPad = (512 - (size % 512)) % 512;
      if (type === "5") {
        fs.mkdirSync(target(name), { recursive: true });
        left = 0; pad = size + dataPad;
      } else if (type === "0") {
        const p = target(name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fd = fs.openSync(p, "w", mode);
        left = size; pad = dataPad;
        if (size === 0) { fs.closeSync(fd); fd = null; }
      } else {
        throw new Error(`unexpected entry type ${type} in image: ${name}`);
      }
    }
  }
  if (fd !== null || left > 0) throw new Error("image archive truncated");
}
