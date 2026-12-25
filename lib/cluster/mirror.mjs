// An image registry on this computer for the containerd of the VMs. It
// downloads, checks and decompresses layers here. The network into a VM is
// slow, so a layer is only a note there with the name of a shared file, and
// containerd reads that file with tdio (see layerProcessor). The image keeps
// its ID, which is about the uncompressed layers, and containerd checks them.
// For everything the mirror does not serve, containerd goes to the registry.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchLayer, parseReference, Registry, removeOldLayers } from "../fast-pull.mjs";

const sha256 = data => "sha256:" + crypto.createHash("sha256").update(data).digest("hex");
export const LAYER = "application/vnd.oci.image.layer.v1.tar+tinydock";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

// Names that mean something else here than in a VM or a pod.
const isPublic = domain => /\.[a-z][a-z0-9-]*(:\d+)?$/i.test(domain) && !/(^|\.)(local|svc|internal|localhost)(:\d+)?$/i.test(domain);

// share(n, name, file) makes a file readable for VM n (from 0) as file/<name>.
export async function startMirror({ share, cacheDir, signal, log = () => {}, patience = 60000, registry = ref => new Registry(ref, null, signal) }) {
  await fsp.mkdir(cacheDir, { recursive: true });
  const images = new Map(), manifests = new Map(), blobs = new Map(), notes = new Map();

  async function resolve(domain, repo, tag) {
    const reg = registry(parseReference(domain === "docker.io" ? repo : `${domain}/${repo}`, tag));
    let { json: manifest } = await reg.manifest(tag);
    if (manifest.manifests) {
      const own = manifest.manifests.find(({ platform }) => platform?.os === "linux" && platform.architecture === "amd64");
      if (!own) throw new Error("no image for linux/amd64");
      ({ json: manifest } = await reg.manifest(own.digest));
    }
    const config = Buffer.from(await (await reg.blob(manifest.config.digest)).arrayBuffer());
    if (sha256(config) !== manifest.config.digest) throw new Error("the image's configuration has another digest");
    const ids = JSON.parse(config).rootfs.diff_ids;
    if (ids.length !== manifest.layers.length) throw new Error("layer count mismatch");
    blobs.set(manifest.config.digest, config);
    const files = new Map(manifest.layers.map((layer, i) => [ids[i].slice(7), fetchLayer(reg, layer, ids[i], cacheDir, () => {})]));
    Promise.allSettled(files.values()).then(() => removeOldLayers(cacheDir)).catch(() => {});
    const layers = ids.map(id => {
      const note = Buffer.from(`${id.slice(7)}\n`);
      blobs.set(sha256(note), note);
      notes.set(sha256(note), files.get(id.slice(7)));
      return { mediaType: LAYER, digest: sha256(note), size: note.length };
    });
    const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: manifest.config.digest, size: config.length }, layers }));
    manifests.set(sha256(body), { body, files });
    return sha256(body);
  }

  async function answer(req, res) {
    const url = new URL(req.url, "http://mirror"), [, n, rest] = /^\/vm\/(\d+)\/v2\/(.*)$/.exec(url.pathname) ?? [];
    if (rest === "") return res.writeHead(200).end();
    const [, repo, kind, reference] = /^(.+)\/(manifests|blobs)\/([^/]+)$/.exec(rest) ?? [];
    if (!repo || !["GET", "HEAD"].includes(req.method)) return res.writeHead(404).end();
    const send = (type, digest, body) => res.writeHead(200, { "Content-Type": type, "Content-Length": body.length, "Docker-Content-Digest": digest })
      .end(req.method === "HEAD" ? undefined : body);
    if (kind === "blobs") {
      const body = blobs.get(reference);
      if (!body) return res.writeHead(404).end();
      // containerd reads the file as soon as it has the note.
      const file = await notes.get(reference);
      if (file) share(Number(n), String(body).trim(), file);
      return send("application/octet-stream", reference, body);
    }
    let digest = reference;
    if (!reference.startsWith("sha256:")) {
      const domain = url.searchParams.get("ns") ?? "docker.io";
      if (!isPublic(domain)) return res.writeHead(404).end();
      const key = `${domain}/${repo}:${reference}`;
      // Several nodes often want the same image at once, and HEAD comes before GET.
      if (!images.has(key)) {
        log(`fetching ${key} for the VMs`);
        const pending = resolve(domain, repo, reference);
        images.set(key, pending);
        pending.catch(() => {}).then(() => setTimeout(() => images.delete(key), 60000).unref());
      }
      digest = await images.get(key);
    }
    const image = manifests.get(digest);
    if (!image) return res.writeHead(404).end();
    // removeOldLayers of any tinydock can have removed them since.
    const done = await Promise.race([Promise.all(image.files.values()), sleep(0, [])]).catch(() => []);
    if (!done.every(file => fs.existsSync(file))) {
      manifests.delete(digest);
      return res.writeHead(404).end();
    }
    // containerd can have the notes from before, and then does not ask for them.
    const files = Promise.all([...image.files].map(async ([name, file]) => share(Number(n), name, await file)));
    await Promise.race([files, sleep(patience, undefined, { ref: false })]);
    send(MANIFEST, digest, image.body);
  }

  // 404 sends containerd to the registry itself, for instance with credentials.
  const server = http.createServer((req, res) => answer(req, res).catch(error => {
    log(`image mirror: ${error.message}; the VM asks the registry itself`);
    if (res.headersSent) res.destroy(); else res.writeHead(404).end();
  }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return server;
}

// Shell commands that make the containerd of k3s on VM n use the mirror. dir is
// a folder of the VM that k3s sees as inside.
export function useMirror(n, port, dir, inside, configDir) {
  return `mkdir -p ${dir}/certs.d/_default ${configDir}
cat > ${dir}/certs.d/_default/hosts.toml <<'EOF'
[host."http://10.0.2.2:${port}/vm/${n}/v2"]
capabilities = ["pull", "resolve"]
override_path = true
EOF
cat > ${dir}/layer <<'EOF'
#!/bin/sh
read -r name && exec tdio cat "file/$name" 8388608
EOF
chmod 755 ${dir}/layer
cat > ${configDir}/tinydock.toml <<'EOF'
version = 3
[plugins.'io.containerd.cri.v1.images'.registry]
config_path = "${inside}/certs.d"
[stream_processors.tinydock]
accepts = ["${LAYER}"]
returns = "application/vnd.oci.image.layer.v1.tar"
path = "${inside}/layer"
EOF`;
}
