// Fetch and decompress layers on the host. The guest streams a docker-save
// archive over the 9p channel (tdio cat) into docker load.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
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
export async function retry(work, signal, delay = 1000) {
  for (let attempt = 1; ; attempt++) {
    try { return await work(); } catch (error) {
      if (attempt === 4 || signal?.aborted || error.permanent) throw error;
      await sleep(delay * 2 ** (attempt - 1), undefined, { signal });
    }
  }
}

class Registry {
  constructor(ref, auth, signal) {
    this.signal = signal;
    this.ref = ref;
    this.auth = auth; // {username,password} | {identitytoken} | null
    this.token = null;
    this.base = `https://${ref.registry}/v2/${ref.repo}`;
  }

  request(url, headers) {
    let last;
    return retry(async () => {
      last = undefined;
      const res = await fetch(url, { headers, redirect: "follow", signal: this.signal });
      if (res.status < 500) return res;
      last = res;
      throw new Error(`HTTP ${res.status}`);
    }, this.signal).catch(error => { if (last) return last; throw error; });
  }

  async fetch(url, headers = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const h = { ...headers };
      if (this.token) h.Authorization = this.token;
      const res = await this.request(url, h);
      if (res.status !== 401 || attempt) return res;
      await res.arrayBuffer().catch(() => {});
      await this.login(parseChallenge(res.headers.get("www-authenticate")));
    }
  }

  async login(ch) {
    if (!ch) throw new Error("registry wants auth but sent no challenge");
    const basic = this.auth?.username
      ? "Basic " + Buffer.from(`${this.auth.username}:${this.auth.password}`).toString("base64")
      : null;
    if (ch.scheme === "basic") {
      if (!basic) throw new Error("registry requires credentials");
      this.token = basic;
      return;
    }
    const u = new URL(ch.realm);
    if (ch.service) u.searchParams.set("service", ch.service);
    u.searchParams.set("scope", ch.scope || `repository:${this.ref.repo}:pull`);
    const res = await this.request(u, basic ? { Authorization: basic } : {});
    if (!res.ok) throw new Error(`token request failed: ${res.status}`);
    const j = await res.json();
    this.token = `Bearer ${j.token || j.access_token}`;
  }

  async manifest(reference) {
    const res = await this.fetch(`${this.base}/manifests/${reference}`, { Accept: ACCEPT });
    if (!res.ok) throw new Error(`manifest ${reference}: HTTP ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    const digest = res.headers.get("docker-content-digest") ||
      "sha256:" + crypto.createHash("sha256").update(body).digest("hex");
    return { json: JSON.parse(body), digest, type: res.headers.get("content-type") || "" };
  }

  async blob(digest) {
    const res = await this.fetch(`${this.base}/blobs/${digest}`);
    if (!res.ok) throw Object.assign(new Error(`blob ${digest}: HTTP ${res.status}`), { permanent: true });
    return res;
  }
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
async function fetchLayer(reg, layer, diffId, cacheDir, onBytes) {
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

async function downloadLayer(reg, layer, diffId, cacheDir, onBytes) {
  const final = path.join(cacheDir, diffId.replace("sha256:", "") + ".tar");
  if (fs.existsSync(final)) return final;
  const tmp = `${final}.${process.pid}.${crypto.randomUUID()}.part`;
  const res = await reg.blob(layer.digest);
  const blobHash = hashing("sha256");
  const diffHash = hashing("sha256");
  const counter = new Transform({ transform(c, _e, cb) { onBytes(c.length); cb(null, c); } });
  const dec = decompressor(layer.mediaType);
  const stages = [Readable.fromWeb(res.body), counter, blobHash];
  if (dec) stages.push(dec);
  stages.push(diffHash, fs.createWriteStream(tmp));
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

// `docker load` only shows progress on a terminal, so call the API directly.
// dockerd reports about ten times a second, and each report to the host starts
// a process on the emulated CPU, so pass on one per second. HTTP/1.0 gives an
// unchunked reply. The request side stays open until Docker's last message,
// because dockerd cancels a load when its client closes early, and is then
// closed, because nc waits for both sides. It also ends if dockerd is gone.
export function loadScript(id, size) {
  return `hold=$(mktemp -u) && mkfifo "$hold" && exec 3<>"$hold" && rm "$hold" || exit 1
{ printf 'POST /images/load?quiet=0 HTTP/1.0\\r\\nContent-Type: application/x-tar\\r\\nContent-Length: ${size}\\r\\n\\r\\n'
  tdio cat file/${id} 8388608
  until read -t 3 -r _ <&3; do pidof dockerd >/dev/null || break; done; } |
  nc 127.0.0.1 2375 | awk '/"Loading layer"/ { t = systime(); if (t == last) next; last = t } { print; fflush() }' |
    while IFS= read -r line; do case "$line" in
      *'"Loading layer"'*) td_progress "$line" ;;
      '{'*) printf '%s\\n' "$line"; echo >&3 ;;
      *) printf '%s\\n' "$line" ;;
    esac; done`;
}

function loadError(output) {
  const message = /"message":("(?:[^"\\]|\\.)*")/.exec(output)?.[1];
  return message ? JSON.parse(message) : (output.trim().split("\n").at(-1) || "no reply from Docker");
}

// Turns archive offsets and dockerd's load events into docker-pull events for
// the registry's layer IDs. layers: [{ id, diff, size }] in archive order.
export function importReporter(layers, emit) {
  let start = 0;
  const parts = layers.map(l => ({ ...l, start: (start += 512), end: (start += Math.ceil(l.size / 512) * 512) }));
  let copying = 0, extracting = -1;
  for (const l of layers) emit({ status: "Copying to VM", id: l.id, progressDetail: { current: 0, total: l.size } });
  return {
    // The small config file before the first layer is ignored.
    copied(end) {
      for (; copying < parts.length; copying++) {
        const l = parts[copying];
        const current = Math.max(0, Math.min(l.size, end - l.start));
        emit({ status: "Copying to VM", id: l.id, progressDetail: { current, total: l.size } });
        if (current < l.size) return;
        emit({ status: "Copied to VM", id: l.id });
      }
    },
    // Docker loads layers in order and skips those it already has.
    loading(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const found = parts.findIndex((l, i) => i >= Math.max(0, extracting) && l.diff === event.id);
      if (found < 0) return;
      for (let i = Math.max(0, extracting); i < found; i++) emit({ status: "Pull complete", id: parts[i].id });
      extracting = found;
      emit({ status: "Extracting", id: parts[found].id, progressDetail: event.progressDetail });
    },
  };
}

// Runs load with the layers' lists where rootfs/dockerd.patch looks for them.
// Only this archive holds the folder's random name, so no other archive can
// skip Docker's own checks. Docker checks layers whose list is missing.
export function verifiedScript(id, lists, load) {
  const dir = `/run/tinydock-verified/${id}`;
  return `( umask 077; mkdir -p ${dir} && tdio cat file/${lists} | tar -x -C ${dir} ) || rm -rf ${dir}
( ${load}
)
td_load=$?; rm -rf ${dir}; exit $td_load`;
}

// emit(obj) writes one docker-pull-style JSON progress message to the client.
// docker(method, path) calls the VM's Docker API; vm is the VM controller.
// detailed reports the copy into the VM and the extraction in bytes. It uses
// a TCP connection inside the guest, which a snapshot must not contain.
export async function fastPull({ fromImage, tag, auth, vm, docker, emit, cacheDir, signal, onImport, detailed = false }) {
  const ref = parseReference(fromImage, tag);
  if (!ref.repoTag) throw new Error("pull by digest is handled by the VM");
  const reg = new Registry(ref, auth, signal);
  emit({ status: `Pulling from ${ref.repo}`, id: ref.tag });

  let { json: man, digest: manDigest } = await reg.manifest(ref.tag);
  if (man.manifests) {
    const pick = man.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64");
    if (!pick) throw new Error("no linux/amd64 image in manifest list");
    manDigest = pick.digest;
    ({ json: man } = await reg.manifest(pick.digest));
  }
  const configDigest = man.config.digest;

  // Already in the VM? Just (re)tag it.
  const have = await docker("GET", `/images/${configDigest}/json`, undefined, signal);
  if (have.status === 200) {
    const [repo, t] = [ref.repoTag.slice(0, ref.repoTag.lastIndexOf(":")), ref.tag];
    await docker("POST", `/images/${configDigest}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(t)}`, undefined, signal);
    emit({ status: `Digest: ${manDigest}` });
    emit({ status: `Status: Image is up to date for ${ref.repoTag}` });
    return;
  }

  const cfgRes = await reg.blob(configDigest);
  const cfgBuf = Buffer.from(await cfgRes.arrayBuffer());
  if ("sha256:" + crypto.createHash("sha256").update(cfgBuf).digest("hex") !== configDigest)
    throw new Error("config digest mismatch");
  const cfg = JSON.parse(cfgBuf);
  const diffIds = cfg.rootfs.diff_ids;
  if (diffIds.length !== man.layers.length) throw new Error("layer count mismatch");

  await fsp.mkdir(cacheDir, { recursive: true });
  const short = (d) => d.replace("sha256:", "").slice(0, 12);
  for (const l of man.layers) emit({ status: "Pulling fs layer", id: short(l.digest) });

  const lists = [];
  const files = await pool(man.layers, 4, async (layer, i) => {
    let got = 0;
    let last = 0;
    const f = await fetchLayer(reg, layer, diffIds[i], cacheDir, (n) => {
      got += n;
      const now = Date.now();
      if (now - last > 250) {
        last = now;
        emit({ status: "Downloading", id: short(layer.digest),
               progressDetail: { current: got, total: layer.size } });
      }
    });
    emit({ status: "Verifying Checksum", id: short(layer.digest) });
    lists[i] = await layerList(f, diffIds[i], signal);
    emit({ status: "Download complete", id: short(layer.digest) });
    return f;
  });

  // docker-save archive: manifest.json + config + layer tars.
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tinydock-pull-"));
  const archive = path.join(tmpDir, "image.tar");
  const cfgName = configDigest.replace("sha256:", "") + ".json";
  const layerNames = diffIds.map((d) => `${d.replace("sha256:", "")}/layer.tar`);
  const manifest = [{ Config: cfgName, RepoTags: [ref.repoTag], Layers: layerNames }];
  const verified = crypto.randomBytes(16).toString("hex");
  const listArchive = path.join(tmpDir, "lists.tar");
  let id, listId;
  try {
    const listed = new Map(lists.map((file, i) => [`${diffIds[i].replace("sha256:", "")}.split.gz`, file]).filter(([, file]) => file));
    await writeTar(listArchive, [...listed].map(([name, file]) => ({ name, file })), signal);
    listId = vm.shareFile(listArchive);
    await writeTar(archive, [
      { name: cfgName, data: cfgBuf },
      ...layerNames.map((name, i) => ({ name, file: files[i] })),
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "tinydock-verified", data: Buffer.from(verified) },
    ], signal);
    signal?.throwIfAborted();
    onImport?.();
    if (detailed) {
      const { size } = await fsp.stat(archive);
      const sizes = await Promise.all(files.map(async f => (await fsp.stat(f)).size));
      const report = importReporter(man.layers.map((l, i) => ({ id: short(l.digest), diff: short(diffIds[i]), size: sizes[i] })), emit);
      id = vm.shareFile(archive, report.copied);
      const { output } = await vm.run(verifiedScript(verified, listId, loadScript(id, size)), { onProgress: report.loading });
      if (!/"stream":"Loaded image/.test(output)) throw new Error(`image load in VM failed: ${loadError(output)}`);
    } else {
      id = vm.shareFile(archive);
      for (const l of man.layers) emit({ status: "Extracting", id: short(l.digest) });
      const { rc, output } = await vm.run(verifiedScript(verified, listId, `tdio cat file/${id} 8388608 | docker load -q`));
      if (rc !== 0) throw new Error(`docker load in VM failed: ${output.trim()}`);
    }
  } finally {
    for (const shared of [id, listId]) if (shared !== undefined) vm.unshareFile(shared);
    await fsp.rm(tmpDir, { recursive: true, force: true });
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
