import { createHmac } from "node:crypto";
import { check, digest, parseIndex, sha } from "./format.mjs";

const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
const empty = digest("");
const digestHeader = "x-amz-meta-tinydock-sha256";

// SigV4 for path-style requests with simple keys, no query and a known payload hash.
// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
export function sign(method, url, hash, { region, access, secret, token }, now = new Date(), blobDigest) {
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const scope = day + "/" + region + "/s3/aws4_request";
  const headers = { host: url.host, "x-amz-content-sha256": hash, "x-amz-date": date };
  if (blobDigest) headers[digestHeader] = blobDigest;
  if (token) headers["x-amz-security-token"] = token;
  const names = Object.keys(headers).sort();
  const signed = names.join(";");
  const canonical = names.map(k => k + ":" + headers[k] + "\n").join("");
  const request = [method, url.pathname, "", canonical, signed, hash].join("\n");
  const algorithm = "AWS4-HMAC-SHA256";
  const text = [algorithm, date, scope, digest(request)].join("\n");
  const key = scope.split("/").reduce(hmac, "AWS4" + secret);
  const signature = hmac(key, text).toString("hex");
  headers.authorization = `${algorithm} Credential=${access}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return headers;
}

export function s3(ref, env = process.env, { parse = parseIndex, immutable = false } = {}) {
  const match = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\/([A-Za-z0-9_.\/-]+)(?:@(sha256:[a-f0-9]{64}))?$/.exec(ref);
  check(match, "Expected s3://BUCKET/PREFIX optionally followed by @sha256:DIGEST");
  const [, bucket, prefix, pin] = match;
  check(!bucket.includes("..") && prefix.split("/").every(p => p && p !== "." && p !== ".."), "Invalid S3 path");
  const region = env.TINYDOCK_S3_REGION || "us-east-1";
  check(/^[a-z0-9-]+$/.test(region), "Invalid S3 region");
  const endpoint = new URL(env.TINYDOCK_S3_ENDPOINT || `https://s3.${region}.amazonaws.com`);
  check(!endpoint.username && !endpoint.password && endpoint.pathname === "/" && !endpoint.search && !endpoint.hash &&
    (endpoint.protocol === "https:" || (endpoint.protocol === "http:" && ["localhost", "127.0.0.1"].includes(endpoint.hostname))),
    "Expected an HTTPS S3 endpoint or loopback HTTP origin");
  const base = new URL(`/${bucket}/${prefix}/`, endpoint);
  const credentials = { region, access: env.TINYDOCK_S3_ACCESS_KEY_ID, secret: env.TINYDOCK_S3_SECRET_ACCESS_KEY,
    token: env.TINYDOCK_S3_SESSION_TOKEN };

  async function request(method, key, signal, body, hash = empty, size, blobDigest) {
    check(credentials.access && credentials.secret, "Set TINYDOCK_S3_ACCESS_KEY_ID and TINYDOCK_S3_SECRET_ACCESS_KEY");
    check(/^[!-~]+$/.test(credentials.access) && (!credentials.token || /^[!-~]+$/.test(credentials.token)),
      "Invalid S3 credential header");
    const url = new URL(key, base);
    const headers = sign(method, url, hash, credentials, new Date(), blobDigest);
    if (body) headers["content-length"] = String(size);
    const res = await fetch(url, { method, headers, body, signal, duplex: "half", redirect: "error" });
    if (res.status !== 200 || method === "PUT") await res.body?.cancel();
    // A missing key can return 403 without bucket listing permission. A
    // write-only publisher can still PUT, but cannot reuse unseen objects.
    if (method === "HEAD" && [403, 404].includes(res.status)) return null;
    check(res.status === 200, `S3 ${method} ${url.pathname} returned ${res.status}`);
    return method === "HEAD" ? res.headers : res.body;
  }
  const indexKey = revision => "indexes/" + revision.slice(7) + ".json";
  const blobKey = blob => "blobs/" + blob.digest.slice(7);
  return {
    pin,
    async resolve(signal) {
      const body = await request("GET", pin ? indexKey(pin) : "manifest.json", signal);
      const chunks = [];
      let size = 0;
      for await (const chunk of body) {
        size += chunk.length;
        check(size <= 65536, "Oversized S3 index");
        chunks.push(chunk);
      }
      const index = Buffer.concat(chunks);
      const revision = sha(index);
      check(!pin || revision === pin, "S3 index digest mismatch");
      parse(index);
      return { index, revision };
    },
    read(blob, signal) {
      return request("GET", blobKey(blob), signal);
    },
    async hasBlob(blob, signal) {
      const headers = await request("HEAD", blobKey(blob), signal);
      return headers?.get(digestHeader) === blob.digest && headers.get("content-length") === String(blob.size);
    },
    put(blob, bytes, signal) {
      return request("PUT", blobKey(blob), signal, bytes, blob.digest.slice(7), blob.size, blob.digest);
    },
    async publish(index, signal) {
      check(!pin, "Cannot publish to a pinned reference");
      const revision = sha(index);
      const keys = [indexKey(revision)];
      if (!immutable) keys.push("manifest.json");
      for (const key of keys) {
        await request("PUT", key, signal, index, revision.slice(7), index.length);
      }
      return revision;
    },
  };
}
