import fs from "node:fs";
import path from "node:path";
import { readBlob, writeBlob } from "./store.mjs";
import { bounded, check, sha, parseIndex, validHash } from "./format.mjs";

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const artifactType = "application/vnd.tinydock.snapshot.v1";
const configType = "application/vnd.tinydock.snapshot.config.v1+json";
const media = { state: "application/vnd.tinydock.snapshot.state.v1+zstd", memory: "application/vnd.tinydock.snapshot.memory.v1" };
const descriptor = (mediaType, bytes) => ({ mediaType, digest: sha(bytes), size: bytes.length });
const json = obj => Buffer.from(JSON.stringify(obj));
const limit = 65536;

function nativeAnnotations(m) {
  const annotations = {
    "io.github.obegron.tinydock.emulator": m.abi,
    "io.github.obegron.tinydock.guest": "linux/amd64",
    "io.github.obegron.tinydock.snapshot": m.id,
  };
  if (m.mem) annotations["io.github.obegron.tinydock.memory-mib"] = String(m.mem);
  if (m.title) annotations["org.opencontainers.image.title"] = m.title;
  return annotations;
}

const native = { artifactType, configType, media, parse: parseIndex, annotations: nativeAnnotations };

export function envelope(index, format = native) {
  const { artifactType, configType, media } = format;
  const m = format.parse(index);
  const annotations = format.annotations?.(m);
  return json({ schemaVersion: 2, mediaType: manifestType, artifactType,
    config: descriptor(configType, index), annotations,
    layers: m.blobs.map(({ role, digest, size }) => ({ mediaType: media[role], digest, size })) });
}

async function resolve(bytes, revision, getConfig, format = native) {
  const { artifactType, configType, media } = format;
  check(bytes.length <= limit && sha(bytes) === revision, "OCI manifest digest mismatch");
  const m = JSON.parse(bytes);
  check(m.schemaVersion === 2 && m.mediaType === manifestType && m.artifactType === artifactType, "Unexpected OCI artifact");
  check(m.config.mediaType === configType && validHash(m.config.digest) && m.config.size <= limit);
  const index = await getConfig(m.config.digest);
  check(sha(index) === m.config.digest && index.length === m.config.size, "OCI config mismatch");
  const { blobs } = format.parse(index);
  check(Array.isArray(m.layers) && m.layers.length === blobs.length);
  for (const [i,b] of blobs.entries()) {
    const l = m.layers[i];
    check(l.mediaType === media[b.role] && l.digest === b.digest && l.size === b.size, "OCI layer mismatch");
  }
  return { revision, index, annotations: m.annotations };
}

export function layout(dir) {
  const base = path.join(dir, "blobs/sha256");
  const file = digest => {
    check(validHash(digest));
    return path.join(base, digest.slice(7));
  };
  return {
    resolve() {
      check(JSON.parse(bounded(path.join(dir, "oci-layout"), limit)).imageLayoutVersion === "1.0.0");
      const list = JSON.parse(bounded(path.join(dir, "index.json"), limit));
      check(list.schemaVersion === 2 && list.manifests.length === 1);
      const ref = list.manifests[0];
      const bytes = bounded(file(ref.digest), limit);
      check(ref.size === bytes.length && ref.mediaType === manifestType);
      return resolve(bytes, ref.digest, d => bounded(file(d), limit));
    },
    read(blob) {
      return readBlob(file(blob.digest));
    },
    put(blob, bytes, signal) {
      fs.mkdirSync(base, { recursive: true });
      return writeBlob(file(blob.digest), bytes, signal);
    },
    publish(index) {
      const bytes = envelope(index);
      const ref = descriptor(manifestType, bytes);
      fs.writeFileSync(file(sha(index)), index, { mode: 0o600 });
      fs.writeFileSync(file(ref.digest), bytes, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "oci-layout"), json({ imageLayoutVersion: "1.0.0" }), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "index.json"), json({ schemaVersion: 2, manifests: [ref] }), { mode: 0o600 });
      return ref.digest;
    },
  };
}

async function small(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    check(size <= limit, "Oversized registry metadata");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function encryptedRegistry(ref, parse) {
  const type = "application/vnd.tinydock.snapshot.encrypted";
  const media = Object.fromEntries(["manifest", "state", "memory"].map(role => [role, type + "." + role + ".v1"]));
  return registry(ref, { parse, artifactType: type + ".v1", configType: type + ".config.v1+json", media });
}

// A pre-issued repository token avoids sending credentials to challenge URLs.
// Only loopback test registries may use HTTP.
export function registry(ref, format = native) {
  const match = /^oci:\/\/([a-zA-Z0-9.-]+(?::\d+)?)\/([a-z0-9]+(?:[._/-][a-z0-9]+)*)(?::([\w][\w.-]{0,127})|@(sha256:[a-f0-9]{64}))$/.exec(ref);
  check(match, "Expected oci://HOST/REPO:TAG or oci://HOST/REPO@sha256:DIGEST");
  const [,host,repo,tag,pin] = match;
  const local = /^(127\.0\.0\.1|localhost):\d+$/.test(host);
  const base = new URL(`${local ? "http" : "https"}://${host}/v2/${repo}/`);
  const headers = {};
  if (!local && process.env.TINYDOCK_REGISTRY_HOST === host && process.env.TINYDOCK_REGISTRY_TOKEN) {
    check(/^[!-~]+$/.test(process.env.TINYDOCK_REGISTRY_TOKEN), "Invalid registry token");
    headers.Authorization = "Bearer " + process.env.TINYDOCK_REGISTRY_TOKEN;
  }

  async function request(method, url, signal, opts = {}, statuses = [200]) {
    const target = new URL(url, base);
    check(target.origin === base.origin && target.pathname.startsWith(base.pathname), "Unexpected upload destination");
    const res = await fetch(target, { method, signal, redirect: "error", ...opts, headers: { ...headers, ...opts.headers } });
    if (!statuses.includes(res.status)) {
      await res.body?.cancel();
      throw new Error(`Registry ${method} ${target.pathname} returned ${res.status}`);
    }
    if (method !== "GET") await res.body?.cancel();
    return res;
  }
  async function has(blob, signal) {
    return (await request("HEAD", "blobs/" + blob.digest, signal, {}, [200,404])).ok;
  }
  async function put(blob, body, signal) {
    const upload = await request("POST", "blobs/uploads/", signal, {}, [202]);
    const location = upload.headers.get("location");
    check(location, "Missing upload URL");
    const url = new URL(location, upload.url || base);
    url.searchParams.set("digest", blob.digest);
    const res = await request("PUT", url, signal, { body, duplex: "half",
      headers: { "content-type": "application/octet-stream", "content-length": String(blob.size) } }, [201]);
    check(res.headers.get("docker-content-digest") === blob.digest, "Registry blob digest mismatch");
  }
  return {
    tag, pin, has, put,
    async resolve(signal) {
      const res = await request("GET", "manifests/" + (pin || tag), signal, { headers: { accept: manifestType } });
      const bytes = await small(res);
      this.manifest = bytes;
      return resolve(bytes, pin || sha(bytes), async d => small(await request("GET", "blobs/" + d, signal)), format);
    },
    async read(blob, signal) {
      return (await request("GET", "blobs/" + blob.digest, signal)).body;
    },
    async publish(index, signal) {
      check(tag, "Push requires a tag");
      const config = descriptor(format.configType, index);
      if (!await has(config, signal)) await put(config, index, signal);
      const bytes = envelope(index, format);
      const res = await request("PUT", "manifests/" + tag, signal,
        { body: bytes, headers: { "content-type": manifestType } }, [201]);
      check(res.headers.get("docker-content-digest") === sha(bytes), "Registry manifest digest mismatch");
      return sha(bytes);
    },
  };
}

export async function verifyCache(dir, pin, index) {
  const bytes = bounded(path.join(dir, "source.json"), limit);
  await resolve(bytes, pin, () => index);
}
