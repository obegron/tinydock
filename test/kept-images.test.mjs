import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseReference } from "../lib/fast-pull.mjs";
import { oldText, removeOldManifests, resolveImage } from "../lib/kept-images.mjs";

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
  const resolve = async () => { asked.length = 0; return resolveImage(reg, parseReference("app", "1"), cacheDir); };
  return { cacheDir, asked, hub, release, resolve };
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

test("only manifests that nobody has used for long are removed", async t => {
  const { cacheDir, resolve } = setup(t);
  await removeOldManifests(cacheDir);
  await resolve();
  const dir = path.join(cacheDir, "manifests"), [first, ...rest] = fs.readdirSync(dir), old = new Date(Date.now() - 61 * 24 * 3600 * 1000);
  fs.utimesSync(path.join(dir, first), old, old);
  await removeOldManifests(cacheDir);
  assert.deepEqual(fs.readdirSync(dir).sort(), rest.sort());
});
