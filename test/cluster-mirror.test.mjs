import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { LAYER, startMirror, useMirror } from "../lib/cluster/mirror.mjs";

const sha256 = data => "sha256:" + crypto.createHash("sha256").update(data).digest("hex");

test("the mirror hands out notes, and shares the layers with the VM that asks", async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "td-mirror-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const layers = ["first layer", "second layer"].map(text => Buffer.from(text)), packed = layers.map(layer => zlib.gzipSync(layer));
  const config = Buffer.from(JSON.stringify({ rootfs: { diff_ids: layers.map(sha256) } }));
  const blobs = new Map([config, ...packed].map(data => [sha256(data), data]));
  const manifest = { config: { digest: sha256(config) }, layers: packed.map(data => ({ digest: sha256(data), mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" })) };
  const gate = Promise.withResolvers(), asked = [], shared = [];
  const registry = ref => ({
    async manifest(tag) {
      asked.push(`${ref.domain}/${ref.repo}:${tag}`);
      if (ref.repo === "private/app") throw new Error("HTTP 401");
      return { json: tag === "1.0" ? { manifests: [{ digest: "other", platform: { os: "linux", architecture: "arm64" } }, { digest: "own", platform: { os: "linux", architecture: "amd64" } }] } : manifest };
    },
    async blob(digest) {
      if (digest === sha256(packed[1])) await gate.promise;
      return new Response(blobs.get(digest));
    },
  });
  const mirror = await startMirror({ cacheDir, registry, patience: 50, share: (n, name, file) => shared.push([n, name, fs.readFileSync(file, "utf8")]) });
  t.after(() => { mirror.closeAllConnections(); mirror.close(); });
  // fetch() does not send some headers, and keeps connections open.
  const get = (url, method = "GET") => new Promise((resolve, reject) => http.request({ agent: false, port: mirror.address().port, host: "127.0.0.1", path: url, method }, async res => {
    const parts = [];
    for await (const part of res) parts.push(part);
    resolve({ status: res.statusCode, digest: res.headers["docker-content-digest"], body: Buffer.concat(parts) });
  }).on("error", reject).end());

  const head = await get("/vm/1/v2/library/app/manifests/1.0?ns=docker.io", "HEAD");
  assert.equal(head.status, 200, "a slow layer does not hold up the manifest");
  const answer = await get(`/vm/1/v2/library/app/manifests/${head.digest}`);
  assert.equal(sha256(answer.body), head.digest);
  assert.deepEqual(asked, ["docker.io/library/app:1.0", "docker.io/library/app:own"], "one download for all requests");
  const image = JSON.parse(answer.body);
  assert.equal(image.config.digest, sha256(config), "the image keeps its ID");
  assert.deepEqual(image.layers.map(({ mediaType }) => mediaType), [LAYER, LAYER]);

  const [first, second] = image.layers.map(({ digest }) => get(`/vm/2/v2/library/app/blobs/${digest}`));
  assert.equal(String((await first).body).trim(), sha256(layers[0]).slice(7));
  assert.equal(shared.some(([n, , text]) => n === 2 && text === "second layer"), false);
  gate.resolve();
  assert.equal(sha256((await second).body), image.layers[1].digest);
  assert.deepEqual(shared.filter(([n]) => n === 2).map(([, name, text]) => [name, text]).sort(), layers.map(layer => [sha256(layer).slice(7), String(layer)]).sort());

  for (const url of ["/vm/1/v2/private/app/manifests/1?ns=docker.io", "/vm/1/v2/app/manifests/1?ns=localhost:5000", "/vm/1/v2/app/manifests/1?ns=registry.default.svc:5000", "/vm/1/v2/app/manifests/1?ns=10.0.2.15:5000",
    `/vm/1/v2/app/manifests/${sha256("unknown")}`, `/vm/1/v2/app/blobs/${sha256("unknown")}`, "/v2/app/manifests/1", "/"]) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal(asked.length, 3, "names of the VM's own network are not looked up here");
  assert.equal((await get("/vm/1/v2/")).status, 200);

  // Another tinydock made room in the cache.
  fs.rmSync(path.join(cacheDir, `${sha256(layers[0]).slice(7)}.tar`));
  assert.equal((await get(`/vm/1/v2/library/app/manifests/${head.digest}`)).status, 404, "the VM then asks the registry itself");
});

test("containerd gets the mirror of its own VM", () => {
  const script = useMirror(2, 5000, "/data", "/inside", "/conf");
  assert.match(script, /http:\/\/10\.0\.2\.2:5000\/vm\/2\/v2"/);
  assert.match(script, /path = "\/inside\/layer"/);
  assert.ok(script.includes(`accepts = ["${LAYER}"]`));
});
