import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mirrorsOf, parseReference } from "../lib/fast-pull.mjs";
import { insteadText, layerIds, oldText, removeOldManifests, resolveImage } from "../lib/kept-images.mjs";

const sha256 = data => "sha256:" + crypto.createHash("sha256").update(data).digest("hex");

function setup(t) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "td-kept-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const store = new Map(), asked = [];
  const add = value => { const body = Buffer.from(JSON.stringify(value)), digest = sha256(body); store.set(digest, body); return digest; };
  const release = text => add({ manifests: [{ digest: add({ config: { digest: add({ text }) }, layers: [] }), platform: { os: "linux", architecture: "amd64" } }] });
  const hub = { tag: release("first"), problem: undefined };
  const reg = {
    async head() { asked.push("head"); if (hub.problem) throw hub.problem; return hub.tag; },
    async manifest(reference) {
      asked.push("manifest");
      if (hub.problem) throw hub.problem;
      const digest = reference.startsWith("sha256:") ? reference : hub.tag, body = store.get(digest);
      return { json: JSON.parse(body), body, digest };
    },
    async blob(digest) { asked.push("blob"); if (hub.problem) throw hub.problem; return new Response(store.get(digest)); },
  };
  const resolve = async mirrors => { asked.length = 0; return resolveImage(reg, parseReference("app", "1"), cacheDir, mirrors); };
  return { cacheDir, asked, hub, release, resolve, store, reg };
}
const text = image => JSON.parse(image.config).text;
const http = status => Object.assign(new Error(`HTTP ${status}`), { status });

test("a kept image only costs the question whether its tag has changed", async t => {
  const { asked, hub, release, resolve } = setup(t);
  assert.equal(text(await resolve()), "first");
  assert.deepEqual(asked, ["manifest", "manifest", "blob"]);
  assert.equal(text(await resolve()), "first");
  assert.deepEqual(asked, ["head"]);
  hub.tag = release("second");
  const image = await resolve();
  assert.equal(text(image), "second", "a tag that has moved is fetched again");
  assert.equal(image.old, undefined);
});

test("the kept image is used when the registry refuses or is away, and says so", async t => {
  const { hub, resolve } = setup(t);
  await resolve();
  for (const [problem, expected] of [[http(429), /Docker Hub allows no more downloads/], [http(503), /HTTP 503/], [new TypeError("fetch failed"), /cannot be reached/]]) {
    hub.problem = problem;
    const image = await resolve();
    assert.equal(text(image), "first");
    assert.match(oldText("app:1", image.old), expected);
  }
});

test("the kept image is not used when the registry says no", async t => {
  const { hub, resolve } = setup(t);
  await resolve();
  for (const problem of [http(401), http(404), Object.assign(new Error("registry requires credentials"), { permanent: true })]) {
    hub.problem = problem;
    await assert.rejects(resolve(), problem);
  }
});

test("a damaged file is fetched again, and without a kept image the problem is reported", async t => {
  const { cacheDir, hub, resolve } = setup(t);
  hub.problem = http(429);
  await assert.rejects(resolve(), hub.problem);
  hub.problem = undefined;
  await resolve();
  const dir = path.join(cacheDir, "manifests");
  for (const name of fs.readdirSync(dir)) if (!name.startsWith("tag-")) fs.writeFileSync(path.join(dir, name), "{}");
  assert.equal(text(await resolve()), "first");
});

test("an image of a digest is that image", async t => {
  const { hub, store, resolve } = setup(t), [{ digest }] = JSON.parse(store.get(hub.tag)).manifests;
  store.set(digest, Buffer.from(JSON.stringify({ ...JSON.parse(store.get(digest)), layers: ["other"] })));
  await assert.rejects(resolve(), /something else/);
});

test("only manifests that nobody has used for long are removed", async t => {
  const { cacheDir, resolve } = setup(t);
  await removeOldManifests(cacheDir);
  await resolve();
  const dir = path.join(cacheDir, "manifests"), [first, ...rest] = fs.readdirSync(dir), old = new Date(Date.now() - 61 * 24 * 3600 * 1000);
  fs.utimesSync(path.join(dir, first), old, old);
  await removeOldManifests(cacheDir);
  assert.deepEqual(fs.readdirSync(dir).sort(), rest.sort());
});

// A registry that has what store has, and tag for the tag. broken: what it says instead.
function mirror(name, store, tag, broken) {
  const asked = [];
  return { name, asked, reg: {
    async manifest(reference) {
      asked.push(reference);
      if (broken?.status) throw broken;
      const digest = reference.startsWith("sha256:") ? reference : tag, body = broken ? Buffer.from("{}") : store.get(digest);
      return { json: JSON.parse(body), body, digest };
    },
    async blob(digest) { asked.push(digest); return new Response(store.get(digest)); },
  } };
}

test("another registry helps when Docker Hub allows no more downloads", async t => {
  const { hub, release, resolve, store, reg } = setup(t);
  hub.problem = http(429);
  const full = mirror("full", store, hub.tag, http(429)), liar = mirror("liar", store, hub.tag, true), good = mirror("good", store, hub.tag);
  // Docker Hub still tells which image it is.
  reg.head = async () => hub.tag;
  const image = await resolve([full, liar, good]);
  assert.equal(text(image), "first");
  assert.equal(image.from, good.reg, "the layers come from there, too");
  assert.equal(good.asked[0], hub.tag, "it is asked for exactly this image");
  assert.match(insteadText("app:1", image.instead), /^Docker Hub allows no more downloads for now\. app:1 comes from good instead, and is the same image$/);
  // A tag that has moved: rather the new image than the kept one.
  hub.tag = release("second");
  const moved = await resolve([good]);
  assert.equal(text(moved), "second");
  assert.equal(moved.old, undefined);
});

test("without the digest from Docker Hub, the tag of the other registry counts", async t => {
  const { hub, resolve, store } = setup(t);
  hub.problem = http(429);
  const { instead, ...image } = await resolve([mirror("good", store, hub.tag)]);
  assert.equal(text(image), "first");
  assert.equal(instead.same, false);
  assert.doesNotMatch(insteadText("app:1", instead), /same image/);
});

test("another registry helps when Docker Hub is down", async t => {
  const { cacheDir, hub, resolve, store } = setup(t), good = mirror("good", store, hub.tag);
  for (const [problem, expected] of [[http(503), /HTTP 503/], [new TypeError("fetch failed"), /cannot be reached/]]) {
    fs.rmSync(path.join(cacheDir, "manifests"), { recursive: true, force: true });
    hub.problem = problem;
    const { instead } = await resolve([good]);
    assert.match(insteadText("app:1", instead), expected);
  }
});

test("the first problem is reported when no other registry helps, and they are not asked when the registry says no", async t => {
  const { hub, resolve, store } = setup(t), other = mirror("other", store, hub.tag, http(404));
  hub.problem = http(429);
  await assert.rejects(resolve([other]), hub.problem);
  other.asked.length = 0;
  for (const problem of [http(401), http(404)]) {
    hub.problem = problem;
    await assert.rejects(resolve([other]), problem);
  }
  assert.deepEqual(other.asked, []);
});

test("only official images have other registries", () => {
  const at = (name, list) => mirrorsOf(parseReference(name, "1"), undefined, list).map(({ reg }) => reg.base);
  assert.deepEqual(at("nginx"), ["https://public.ecr.aws/v2/docker/library/nginx", "https://mirror.gcr.io/v2/library/nginx"]);
  for (const name of ["grafana/grafana", "ghcr.io/library/nginx", "quay.io/a/b"]) assert.deepEqual(at(name), []);
  assert.deepEqual(at("nginx", "registry.example.com/hub/library/"), ["https://registry.example.com/v2/hub/library/nginx"]);
  assert.deepEqual(at("nginx", ""), []);
});

test("digests of an image that lead out of the cache are refused", async t => {
  const { hub, resolve, store, reg } = setup(t), add = value => { const body = Buffer.from(JSON.stringify(value)), digest = sha256(body); store.set(digest, body); return digest; };
  const good = "sha256:" + "a".repeat(64), bad = "sha256:../../../Documents/backup";
  const config = ids => Buffer.from(JSON.stringify({ rootfs: { diff_ids: ids } }));
  assert.deepEqual(layerIds(config([good]), { layers: [{}] }), [good]);
  for (const ids of [[bad], ["sha256:" + "A".repeat(64)], "x", undefined]) assert.throws(() => layerIds(config(ids), { layers: [{}] }), /not a digest/);
  assert.throws(() => layerIds(config([good, good]), { layers: [{}] }), /layer count/);
  hub.tag = add({ config: { digest: add({ text: "x" }) }, layers: [{ digest: bad }] });
  await assert.rejects(resolve(), /digest that is not one/);
  assert.ok(reg);
});
