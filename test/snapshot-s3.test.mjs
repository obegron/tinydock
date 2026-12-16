import test from "node:test";
import assert from "node:assert/strict";
import { digest, sha } from "../lib/snapshot/format.mjs";
import { s3, sign } from "../lib/snapshot/s3.mjs";
import { storageCommand } from "../lib/snapshot/transfer.mjs";

const env = { TINYDOCK_S3_ACCESS_KEY_ID: "test", TINYDOCK_S3_SECRET_ACCESS_KEY: "secret" };
const ref = "s3://tinydock/demo";

test("S3 SigV4 with session credentials matches curl --aws-sigv4", () => {
  const url = new URL("https://s3.us-east-1.amazonaws.com/tinydock/demo/manifest.json");
  const headers = sign("GET", url, digest(""), {
    region: "us-east-1", access: "test", secret: "secret", token: "token",
  }, new Date("2025-01-01T00:00:00Z"));
  assert.equal(headers.authorization, "AWS4-HMAC-SHA256 Credential=test/20250101/us-east-1/s3/aws4_request, " +
    "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, " +
    "Signature=bb2cc2edb58689798869eebbe7caf11e2086e87bc7df2590b8145cc2fef02b83");
});

test("S3 rejects ambiguous paths, insecure endpoints and unpinned reads of guest memory", async () => {
  for (const suffix of ["/..", "/./test", "//a", "?a", "#b", "/%2f", "@latest"]) {
    assert.throws(() => s3(ref + suffix, env));
  }
  for (const endpoint of ["http://example.org", "https://a:b@example.org", "https://example.org/path"]) {
    assert.throws(() => s3(ref, { ...env, TINYDOCK_S3_ENDPOINT: endpoint }));
  }
  await assert.rejects(s3(ref, {}).resolve(), /ACCESS_KEY_ID/);
  for (const action of ["pull", "verify"]) {
    await assert.rejects(storageCommand([action, ref], "", new AbortController().signal), /trusted|pinned/);
  }
});

test("pinned S3 reads use the immutable key and reject substituted or oversized indexes", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const pin = sha("original");
  const source = s3(ref + "@" + pin, env);
  let body = "replacement";
  globalThis.fetch = async (url, opts) => {
    assert.equal(url.pathname, "/tinydock/demo/indexes/" + pin.slice(7) + ".json");
    assert.equal(opts.redirect, "error");
    return new Response(body);
  };
  await assert.rejects(source.resolve(), /digest mismatch/);
  body = "x".repeat(65537);
  await assert.rejects(source.resolve(), /Oversized/);
});

test("S3 publishes the moving prefix only after the pinned index succeeds", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  const index = Buffer.from("index");
  let status = 403;
  globalThis.fetch = async (url, opts) => {
    assert.equal(opts.headers["x-amz-content-sha256"], digest(index));
    assert.equal(opts.method, "PUT");
    calls.push(url.pathname);
    return new Response(null, { status });
  };
  const writer = s3(ref, env);
  await assert.rejects(writer.publish(index), /403/);
  const immutable = "/tinydock/demo/indexes/" + digest(index) + ".json";
  assert.deepEqual(calls, [immutable]);
  status = 200;
  assert.equal(await writer.publish(index), sha(index));
  assert.deepEqual(calls, [immutable, immutable, "/tinydock/demo/manifest.json"]);
});
