// What an image consists of: its manifests and its configuration. They are kept beside the
// layers. Docker Hub counts each manifest that it sends to somebody without an account, but
// not the question whether a tag has changed. So a start with kept images counts for
// nothing, and works when the registry refuses or cannot be reached.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

const DAYS = 24 * 3600 * 1000;
const sha256 = data => "sha256:" + crypto.createHash("sha256").update(data).digest("hex");
export const isDigest = text => /^sha256:[0-9a-f]{64}$/.test(text ?? "");

async function write(file, data) {
  const part = `${file}.${process.pid}.${crypto.randomUUID()}.part`;
  try {
    await fsp.writeFile(part, data);
    await fsp.rename(part, file);
  } catch (error) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

// Not when the registry says that the image does not exist, or is not for this user.
const temporary = error => error.status === 429 || error.status >= 500 || (error.status === undefined && !error.permanent && error.name !== "AbortError");
const reason = ({ registry }, error) => {
  const who = registry === "registry-1.docker.io" ? "Docker Hub" : registry;
  return error.status === 429 ? `${who} allows no more downloads for now` : error.status ? `${who} has a problem (HTTP ${error.status})` : `${who} cannot be reached`;
};

// Resolves to { manifest, digest, configDigest, config, old, from, instead }.
// old: why it is the kept one, and from when. from: the registry that has the layers.
// mirrors: [{ name, reg }], others with the same images, for when the registry allows no
// more downloads, or has a problem. instead: which one it was, and why.
export async function resolveImage(reg, ref, cacheDir, mirrors = []) {
  const dir = path.join(cacheDir, "manifests"), at = digest => path.join(dir, digest.slice(7));
  const tagFile = path.join(dir, `tag-${sha256(`${ref.registry}/${ref.repo}:${ref.tag}`).slice(7)}`);
  // Only what still has its digest counts.
  const read = async digest => {
    if (!isDigest(digest)) return;
    const data = await fsp.readFile(at(digest)).catch(() => {});
    if (!data || sha256(data) !== digest) return;
    const now = new Date();
    await fsp.utimes(at(digest), now, now).catch(() => {});
    return data;
  };
  // A cache that cannot be written only makes the next start slower.
  const keep = (digest, data) => data && isDigest(digest) && sha256(data) === digest ? fsp.mkdir(dir, { recursive: true }).then(() => write(at(digest), data)).catch(() => {}) : undefined;
  const get = async reference => {
    const { json, digest, body } = await from.manifest(reference);
    if (isDigest(reference) && sha256(body) !== reference) throw new Error("the registry sent something else than it was asked for");
    await keep(digest, body);
    return { json, digest };
  };
  let from = reg, instead;
  const getFrom = async reference => {
    try { return await get(reference); } catch (error) {
      if (!temporary(error) || from !== reg || !mirrors.length) throw error;
      // Asking for the digest is not a download. With it, the image is the same for certain.
      const exact = isDigest(reference) ? reference : error.status === 429 ? await reg.head(reference).catch(() => {}) : undefined;
      for (const wanted of new Set([exact, reference])) for (const mirror of wanted ? mirrors : []) {
        from = mirror.reg;
        try {
          const found = await get(wanted);
          instead = { why: reason(ref, error), name: mirror.name, same: isDigest(wanted) };
          return found;
        } catch (problem) { if (problem.name === "AbortError") throw problem; }
      }
      from = reg;
      throw error;
    }
  };

  const note = await fsp.readFile(tagFile, "utf8").then(JSON.parse).catch(() => {});
  let top = note && await read(note.digest), old;
  if (top) {
    const kept = { json: JSON.parse(top), digest: note.digest };
    try {
      const digest = await reg.head(ref.tag);
      top = digest === note.digest ? kept : undefined;
    } catch (error) {
      if (!temporary(error)) throw error;
      top = kept;
      old = { why: reason(ref, error), since: new Date(note.checked) };
    }
  }
  if (!top) {
    const kept = note && await read(note.digest);
    try { top = await getFrom(ref.tag); } catch (error) {
      if (!kept || !temporary(error)) throw error;
      top = { json: JSON.parse(kept), digest: note.digest };
      old = { why: reason(ref, error), since: new Date(note.checked) };
    }
  }
  if (!old && isDigest(top.digest)) await fsp.mkdir(dir, { recursive: true }).then(() => write(tagFile, JSON.stringify({ name: `${ref.registry}/${ref.repo}:${ref.tag}`, digest: top.digest, checked: Date.now() }))).catch(() => {});

  let { json: manifest, digest } = top;
  if (manifest.manifests) {
    const own = manifest.manifests.find(({ platform }) => platform?.os === "linux" && platform.architecture === "amd64");
    if (!own) throw new Error("no image for linux/amd64");
    digest = own.digest;
    const data = await read(digest);
    manifest = data ? JSON.parse(data) : (await getFrom(digest)).json;
  }
  // The digests become names of files on this computer.
  if (![manifest.config?.digest, ...(manifest.layers ?? []).map(({ digest }) => digest)].every(isDigest)) throw Object.assign(new Error("the image's manifest has a digest that is not one"), { permanent: true });
  const configDigest = manifest.config.digest;
  let config = await read(configDigest);
  if (!config) {
    config = Buffer.from(await (await from.blob(configDigest)).arrayBuffer());
    if (sha256(config) !== configDigest) throw new Error("the image's configuration has another digest");
    await keep(configDigest, config);
  }
  return { manifest, digest, configDigest, config, old, from, instead };
}

// The IDs of an image's layers, which become names of files on this computer
export function layerIds(config, manifest) {
  const ids = JSON.parse(config).rootfs?.diff_ids;
  if (!Array.isArray(ids) || !ids.every(isDigest)) throw Object.assign(new Error("the image's configuration has a layer ID that is not a digest"), { permanent: true });
  if (ids.length !== manifest.layers.length) throw new Error("layer count mismatch");
  return ids;
}

export const oldText = (name, { why, since }) => `${why}. This is ${name} as it was on ${since.toISOString().slice(0, 16).replace("T", " at ")} UTC`;

export const insteadText = (name, { why, name: mirror, same }) => `${why}. ${name} comes from ${mirror} instead${same ? ", and is the same image" : ""}`;

// They are small, so only those that nobody has used for long go.
export async function removeOldManifests(cacheDir, age = 60 * DAYS) {
  const dir = path.join(cacheDir, "manifests");
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    const file = path.join(dir, name), stat = await fsp.stat(file).catch(() => {});
    if (stat && Date.now() - stat.mtimeMs > (name.endsWith(".part") ? DAYS : age)) await fsp.rm(file, { force: true }).catch(() => {});
  }
}
