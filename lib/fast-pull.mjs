// Fetch and decompress layers on the host. The guest streams a docker-save
// archive over the 9p channel (tdio cat) into docker load.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { LayerImage } from "./erofs.mjs";
import { insteadText, layerIds, oldText, removeOldManifests, resolveImage } from "./kept-images.mjs";
import { layerList } from "./tar-split.mjs";

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export function parseReference(fromImage, tag) {
  let name = fromImage;
  let digest = null;
  const at = name.indexOf("@");
  if (at >= 0) {
    digest = name.slice(at + 1);
    name = name.slice(0, at);
  }
  const lastSlash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  if (colon > lastSlash) {
    tag = tag || name.slice(colon + 1);
    name = name.slice(0, colon);
  }
  if (tag && tag.startsWith("sha256:")) {
    digest = tag;
    tag = null;
  }
  let domain = "docker.io";
  const first = name.split("/")[0];
  if (name.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")) {
    domain = first;
    name = name.slice(first.length + 1);
  }
  if (domain === "docker.io" && !name.includes("/")) name = `library/${name}`;
  tag = tag || (digest ? null : "latest");
  const registry = domain === "docker.io" ? "registry-1.docker.io" : domain;
  const familiar = (domain === "docker.io" ? name.replace(/^library\//, "") : `${domain}/${name}`);
  return { domain, registry, repo: name, tag, digest, familiar, repoTag: tag ? `${familiar}:${tag}` : null };
}

function parseChallenge(h) {
  const m = /^(\w+)\s+(.*)$/.exec(h || "");
  if (!m) return null;
  const params = {};
  for (const p of m[2].matchAll(/(\w+)="([^"]*)"/g)) params[p[1]] = p[2];
  return { scheme: m[1].toLowerCase(), ...params };
}

// A short network problem should not end a download of many layers.
export async function retry(work, signal, delay = 1000, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try { return await work(); } catch (error) {
      if (attempt === attempts || signal?.aborted || error.permanent) throw error;
      await sleep(delay * 2 ** (attempt - 1), undefined, { signal });
    }
  }
}

export class Registry {
  constructor(ref, auth, signal, attempts) {
    this.attempts = attempts; // for a manifest
    this.signal = signal;
    this.ref = ref;
    this.auth = auth; // {username,password} | {identitytoken} | null
    this.token = null;
    this.base = `https://${ref.registry}/v2/${ref.repo}`;
  }

  request(url, headers, { method, attempts } = {}) {
    let last;
    return retry(async () => {
      last = undefined;
      const res = await fetch(url, { method, headers, redirect: "follow", signal: this.signal });
      if (res.status < 500) return res;
      last = res;
      throw new Error(`HTTP ${res.status}`);
    }, this.signal, 1000, attempts).catch(error => { if (last) return last; throw error; });
  }

  async fetch(url, headers = {}, options) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const h = { ...headers };
      if (this.token) h.Authorization = this.token;
      const res = await this.request(url, h, options);
      if (res.status !== 401 || attempt) return res;
      await res.arrayBuffer().catch(() => {});
      await this.login(parseChallenge(res.headers.get("www-authenticate")), options);
    }
  }

  async login(ch, options) {
    if (!ch) throw Object.assign(new Error("registry wants auth but sent no challenge"), { permanent: true });
    const basic = this.auth?.username
      ? "Basic " + Buffer.from(`${this.auth.username}:${this.auth.password}`).toString("base64")
      : null;
    if (ch.scheme === "basic") {
      if (!basic) throw Object.assign(new Error("registry requires credentials"), { permanent: true });
      this.token = basic;
      return;
    }
    const u = new URL(ch.realm);
    if (ch.service) u.searchParams.set("service", ch.service);
    u.searchParams.set("scope", ch.scope || `repository:${this.ref.repo}:pull`);
    const res = await this.request(u, basic ? { Authorization: basic } : {}, { attempts: options?.attempts });
    if (!res.ok) throw Object.assign(new Error(`token request failed: ${res.status}`), { status: res.status });
    const j = await res.json();
    this.token = `Bearer ${j.token || j.access_token}`;
  }

  // The digest that a tag has now, or undefined if the registry does not say. Whoever
  // asks this has the image already, and does not want to wait for long.
  async head(reference) {
    const res = await this.fetch(`${this.base}/manifests/${reference}`, { Accept: ACCEPT }, { method: "HEAD", attempts: 2 });
    if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`manifest ${reference}: HTTP ${res.status}`), { status: res.status });
    return res.ok ? res.headers.get("docker-content-digest") ?? undefined : undefined;
  }

  async manifest(reference) {
    const res = await this.fetch(`${this.base}/manifests/${reference}`, { Accept: ACCEPT }, { attempts: this.attempts });
    if (!res.ok) throw Object.assign(new Error(`manifest ${reference}: HTTP ${res.status}`), { status: res.status });
    const body = Buffer.from(await res.arrayBuffer());
    const digest = res.headers.get("docker-content-digest") ||
      "sha256:" + crypto.createHash("sha256").update(body).digest("hex");
    return { json: JSON.parse(body), body, digest, type: res.headers.get("content-type") || "" };
  }

  async blob(digest) {
    const res = await this.fetch(`${this.base}/blobs/${digest}`);
    if (!res.ok) throw Object.assign(new Error(`blob ${digest}: HTTP ${res.status}`), { permanent: true });
    return res;
  }
}

// Registries with the same official images as Docker Hub, for anybody. They never get
// the user's credentials.
const MIRRORS = "public.ecr.aws/docker/library,mirror.gcr.io/library";
export function mirrorsOf(ref, signal, list = process.env.TINYDOCK_MIRRORS ?? MIRRORS) {
  if (ref.domain !== "docker.io" || !ref.repo.startsWith("library/")) return [];
  return list.split(",").map(name => name.trim().replace(/\/+$/, "")).filter(Boolean).map(name => {
    const [registry, ...folder] = name.split("/");
    return { name: registry, reg: new Registry({ registry, repo: [...folder, ref.repo.slice("library/".length)].join("/") }, null, signal, 2) };
  });
}

function hashing(algo) {
  const h = crypto.createHash(algo);
  const t = new Transform({
    transform(chunk, _enc, cb) { h.update(chunk); cb(null, chunk); },
  });
  t.digest = () => "sha256:" + h.digest("hex");
  return t;
}

function decompressor(mediaType) {
  if (/zstd/.test(mediaType)) {
    if (!zlib.createZstdDecompress) throw Object.assign(new Error("this Node.js has no zstd support"), { permanent: true });
    return zlib.createZstdDecompress();
  }
  if (/gzip/.test(mediaType)) return zlib.createGunzip();
  if (/tar$|diff\.tar$/.test(mediaType) || mediaType.endsWith("layer.v1.tar")) return null;
  throw Object.assign(new Error(`unsupported layer type ${mediaType}`), { permanent: true });
}

// Download one layer into the cache as an uncompressed tar named by its diff id.
export async function fetchLayer(reg, layer, diffId, cacheDir, onBytes) {
  return retry(async () => {
    let received = 0;
    try {
      return await downloadLayer(reg, layer, diffId, cacheDir, bytes => { received += bytes; onBytes(bytes); });
    } catch (error) {
      onBytes(-received);
      throw error;
    }
  }, reg.signal);
}

// A small download can unpack to a thousand times its size. Stops while the disk of this computer
// still has room for others: 1 GiB, or a twentieth of a small disk.
export function keepRoom(dir, every = 64 * 2 ** 20, look = fsp.statfs) {
  let next = 0, size = 0;
  return new Transform({
    async transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size < next) return done(null, chunk);
      next = size + every;
      const { bavail, blocks, bsize } = await look(dir).catch(() => ({})); // not every file system can say
      if (bavail * bsize < Math.min(2 ** 30, blocks * bsize / 20) + every) return done(Object.assign(new Error(`the image does not fit: only ${Math.round(bavail * bsize / 2 ** 20)} MiB are free in ${dir}`), { permanent: true }));
      done(null, chunk);
    },
  });
}

async function downloadLayer(reg, layer, diffId, cacheDir, onBytes) {
  const final = path.join(cacheDir, diffId.replace("sha256:", "") + ".tar");
  if (await used(final)) return final;
  const tmp = `${final}.${process.pid}.${crypto.randomUUID()}.part`;
  const res = await reg.blob(layer.digest);
  const blobHash = hashing("sha256");
  const diffHash = hashing("sha256");
  const counter = new Transform({ transform(c, _e, cb) { onBytes(c.length); cb(null, c); } });
  const dec = decompressor(layer.mediaType);
  const stages = [Readable.fromWeb(res.body), counter, blobHash];
  if (dec) stages.push(dec);
  stages.push(keepRoom(cacheDir), diffHash, fs.createWriteStream(tmp));
  try {
    await pipeline(...stages);
    if (blobHash.digest() !== layer.digest) throw new Error(`digest mismatch for ${layer.digest}`);
    if (diffHash.digest() !== diffId) throw new Error(`diff id mismatch for ${layer.digest}`);
    await fsp.rename(tmp, final);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  return final;
}

// Marks a cached layer as used now, for removeOldLayers. False: it is not there.
async function used(file) {
  const now = new Date();
  try { await fsp.utimes(file, now, now); } catch (error) {
    if (error.code === "ENOENT") return false;
    // A cache that is read-only still works.
  }
  return true;
}

// ---- minimal ustar writer ------------------------------------------------------
function tarHeader(name, size) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100);
  b.write("0000644\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  b.write(size.toString(8).padStart(11, "0") + "\0", 124);
  b.write("00000000000\0", 136);
  b.write("        ", 148);
  b.write("0", 156);
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return b;
}

async function writeTar(out, entries, signal) {
  const fh = await fsp.open(out, "w");
  try {
    for (const e of entries) {
      signal?.throwIfAborted();
      const size = e.data ? e.data.length : (await fsp.stat(e.file)).size;
      await fh.write(tarHeader(e.name, size));
      if (e.data) await fh.write(e.data);
      else {
        const src = fs.createReadStream(e.file, { highWaterMark: 1 << 20, signal });
        for await (const chunk of src) await fh.write(chunk);
      }
      const pad = (512 - (size % 512)) % 512;
      if (pad) await fh.write(Buffer.alloc(pad));
    }
    await fh.write(Buffer.alloc(1024));
  } finally {
    await fh.close();
  }
}

async function pool(items, n, fn) {
  const queue = items.map((x, i) => [x, i]);
  const out = [];
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (queue.length) {
      const [x, i] = queue.shift();
      out[i] = await fn(x, i);
    }
  }));
  return out;
}

// A tinydock that was killed during a pull leaves its images and downloads behind.
export async function removeOldImages(cacheDir, age = 24 * 3600 * 1000) {
  for (const name of await fsp.readdir(cacheDir)) {
    if (!/^images-\w{6}$|\.part$/.test(name)) continue;
    const dir = path.join(cacheDir, name), stat = await fsp.stat(dir).catch(() => {});
    if (stat && Date.now() - stat.mtimeMs > age) await fsp.rm(dir, { recursive: true, force: true });
  }
}

const HOUR = 3600 * 1000;
const cacheLimit = () => {
  const limit = Number(process.env.TINYDOCK_LAYER_CACHE_GB || 10);
  return (limit >= 0 ? limit : 10) * 1e9;
};

// Keeps the cache below limit bytes. The layers that were used longest ago go
// first. Another tinydock can still read one that was used a moment ago.
export async function removeOldLayers(cacheDir, limit = cacheLimit(), age = HOUR) {
  const layers = new Map(); // hex digest -> { files, size, at: when it was last used }
  for (const name of await fsp.readdir(cacheDir)) {
    const id = /^([0-9a-f]{64})\.(tar|split\.gz)$/.exec(name)?.[1];
    const stat = id && await fsp.stat(path.join(cacheDir, name)).catch(() => {});
    if (!stat) continue;
    const layer = layers.get(id) ?? { files: [], size: 0, at: 0 };
    layer.files.push(path.join(cacheDir, name));
    layer.size += stat.size;
    layer.at = Math.max(layer.at, stat.mtimeMs);
    layers.set(id, layer);
  }
  let total = 0;
  for (const { size } of layers.values()) total += size;
  for (const { files, size, at } of [...layers.values()].sort((a, b) => a.at - b.at)) {
    if (total <= limit || Date.now() - at < age) return;
    // Windows cannot delete a file that is open. The next pull tries again.
    const removed = await Promise.all(files.map(file => fsp.rm(file, { force: true }).then(() => true, () => false)));
    if (removed.every(Boolean)) total -= size;
  }
}

// Reports how far the VM has read each layer, which is also how far Docker has
// unpacked it. layers: [{ id, size }] in the order in which Docker loads them.
export function extractReporter(layers, emit) {
  let next = 0, last = 0;
  return (index, end) => {
    // Docker skips layers it already has.
    for (; next < index; next++) emit({ status: "Pull complete", id: layers[next].id });
    const { id, size } = layers[index], now = Date.now();
    if (now - last < 250 && end > 0 && end < size) return;
    last = now;
    emit({ status: "Extracting", id, progressDetail: { current: Math.min(end, size), total: size } });
  };
}

// Loads an image whose layers tinydock has checked. Docker (rootfs/dockerd.patch)
// reads them from pipes in a folder that also holds their lists. Only this
// archive holds the folder's random name, so no other archive can skip Docker's
// own checks. archive, lists and layers[].file are shared files.
export function loadScript({ token, archive, lists, layers }) {
  const dir = `/run/tinydock-verified/${token}`;
  return `td_jobs=
umask 077
mkdir -p ${dir} && tdio cat file/${lists} | tar -x -C ${dir} || exit 1
cd ${dir} || exit 1
${layers.map(({ name, file }) => `mkfifo ${name}.data && { tdio cat file/${file} 8388608 >${name}.data & td_jobs="$td_jobs $!"; }`).join("\n")}
tdio cat file/${archive} | docker load -q
td_load=$?
[ -z "$td_jobs" ] || kill $td_jobs 2>/dev/null
wait
cd / && rm -rf ${dir}
exit $td_load`;
}

// emit(obj) writes one docker-pull-style JSON progress message to the client.
// docker(method, path) calls the VM's Docker API; vm is the VM controller.
export async function fastPull({ fromImage, tag, auth, vm, docker, emit, cacheDir, signal, onImport }) {
  const ref = parseReference(fromImage, tag);
  if (ref.digest || !ref.repoTag) throw new Error("pull by digest is handled by the VM");
  const reg = new Registry(ref, auth, signal);
  emit({ status: `Pulling from ${ref.repo}`, id: ref.tag }, { open: false });

  const { manifest: man, digest: manDigest, configDigest, config: cfgBuf, old, from, instead } = await resolveImage(reg, ref, cacheDir, mirrorsOf(ref, signal));
  if (instead) emit({ status: `tinydock: ${insteadText(ref.repoTag, instead)}` }, { open: false });
  if (old) emit({ status: `tinydock: ${oldText(ref.repoTag, old)}` }, { open: false });

  // Already in the VM? Just (re)tag it.
  const have = await docker("GET", `/images/${configDigest}/json`, undefined, signal);
  if (have.status === 200) {
    const [repo, t] = [ref.repoTag.slice(0, ref.repoTag.lastIndexOf(":")), ref.tag];
    await docker("POST", `/images/${configDigest}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(t)}`, undefined, signal);
    emit({ status: `Digest: ${manDigest}` });
    emit({ status: `Status: Image is up to date for ${ref.repoTag}` });
    return;
  }

  const diffIds = layerIds(cfgBuf, man);

  await fsp.mkdir(cacheDir, { recursive: true });
  const short = (d) => d.replace("sha256:", "").slice(0, 12);
  for (const l of man.layers) emit({ status: "Pulling fs layer", id: short(l.digest) });

  const lists = [], images = [];
  const files = await pool(man.layers, 4, async (layer, i) => {
    let got = 0;
    let last = 0;
    const f = await fetchLayer(from, layer, diffIds[i], cacheDir, (n) => {
      got += n;
      const now = Date.now();
      if (now - last > 250) {
        last = now;
        emit({ status: "Downloading", id: short(layer.digest),
               progressDetail: { current: got, total: layer.size } });
      }
    });
    emit({ status: "Verifying Checksum", id: short(layer.digest) });
    images[i] = new LayerImage();
    lists[i] = await layerList(f, diffIds[i], signal, entry => images[i].add(entry));
    emit({ status: "Download complete", id: short(layer.digest) });
    return f;
  });

  // A docker-save archive with manifest.json and the config. Docker reads the
  // layers through pipes, except those without a list. A pipe can be read only
  // once, so a layer that an image has twice also goes into the archive.
  // All of it can be as large as the layers, and /tmp can be small or in RAM.
  await removeOldImages(cacheDir);
  const imageDir = await fsp.mkdtemp(path.join(cacheDir, "images-"));
  const hex = d => d.replace("sha256:", "");
  const layerNames = diffIds.map(d => `${hex(d)}/layer.tar`);
  const manifest = [{ Config: `${hex(configDigest)}.json`, RepoTags: [ref.repoTag], Layers: layerNames }];
  const piped = files.map((_, i) => !!lists[i] && diffIds.indexOf(diffIds[i]) === diffIds.lastIndexOf(diffIds[i]));
  const token = crypto.randomBytes(16).toString("hex");
  const shared = [];
  const share = (file, onRead) => { shared.push(vm.shareFile(file, onRead)); return shared.at(-1); };
  try {
    // What the VM reads for each layer: its archive, or its image.
    const unpacked = [], sources = [...files];
    for (const [i, file] of files.entries()) {
      if (!piped[i]) continue;
      const image = path.join(imageDir, `${i}.erofs`);
      unpacked[i] = await images[i].write(file, image, signal);
      if (unpacked[i] !== null) sources[i] = image;
    }
    const sizes = await Promise.all(sources.map(async file => (await fsp.stat(file)).size));
    const listArchive = path.join(imageDir, "lists.tar"), archive = path.join(imageDir, "image.tar");
    await writeTar(listArchive, files.flatMap((_, i) => piped[i] ? [
      { name: `${hex(diffIds[i])}.split.gz`, file: lists[i] },
      { name: `${hex(diffIds[i])}.size`, data: Buffer.from(String(sizes[i])) },
      ...(sources[i] !== files[i] ? [{ name: `${hex(diffIds[i])}.unpacked`, data: Buffer.from(String(unpacked[i])) }] : []),
    ] : []), signal);
    const stored = new Map(files.flatMap((file, i) => piped[i] ? [] : [[layerNames[i], file]]));
    await writeTar(archive, [
      { name: manifest[0].Config, data: cfgBuf },
      ...[...stored].map(([name, file]) => ({ name, file })),
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "tinydock-verified", data: Buffer.from(token) },
    ], signal);
    signal?.throwIfAborted();
    onImport?.();
    for (const [i, l] of man.layers.entries()) emit({ status: "Extracting", id: short(l.digest), progressDetail: { current: 0, total: sizes[i] } });
    const report = extractReporter(man.layers.map((l, i) => ({ id: short(l.digest), size: sizes[i] })), emit);
    const { rc, output } = await vm.run(loadScript({
      token, archive: share(archive), lists: share(listArchive),
      layers: sources.flatMap((file, i) => piped[i] ? [{ name: hex(diffIds[i]), file: share(file, end => report(i, end)) }] : []),
    }));
    if (rc !== 0) throw new Error(`docker load in VM failed: ${output.trim()}`);
  } finally {
    for (const id of shared) vm.unshareFile(id);
    await fsp.rm(imageDir, { recursive: true, force: true });
    await removeOldLayers(cacheDir).catch(() => {});
    await removeOldManifests(cacheDir).catch(() => {});
  }
  for (const l of man.layers) emit({ status: "Pull complete", id: short(l.digest) });
  emit({ status: `Digest: ${manDigest}` });
  emit({ status: `Status: Downloaded newer image for ${ref.repoTag}` });
}

export function decodeRegistryAuth(header) {
  if (!header) return null;
  try {
    const j = JSON.parse(Buffer.from(header.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
    if (j.identitytoken) return { username: "<token>", password: j.identitytoken };
    if (j.username) return { username: j.username, password: j.password };
  } catch {}
  return null;
}
