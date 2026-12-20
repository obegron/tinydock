// Run only against an explicitly supplied disposable localhost test store.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { emulatorEngine, localBochs } from "../lib/dist.mjs";

const port = process.argv[2];
assert.match(port || "", /^\d{1,5}$/);
const provider = { "--garage": "Garage", "--rustfs": "RustFS" }[process.argv[3]];
const s3 = provider || process.argv[3] === "--s3";
assert.ok(!process.argv[3] || s3, "Unknown test store");
if (s3) {
  process.env.TINYDOCK_S3_ENDPOINT = "http://127.0.0.1:" + port;
  if (provider) assert.ok(process.env.S3_TEST_ID && process.env.S3_TEST_SECRET);
  process.env.TINYDOCK_S3_REGION = provider === "Garage" ? "garage" : "us-east-1";
  process.env.TINYDOCK_S3_ACCESS_KEY_ID = provider ? process.env.S3_TEST_ID : "test";
  process.env.TINYDOCK_S3_SECRET_ACCESS_KEY = provider ? process.env.S3_TEST_SECRET : "test";
  delete process.env.S3_TEST_ID;
  delete process.env.S3_TEST_SECRET;
  delete process.env.TINYDOCK_S3_SESSION_TOKEN;
}
const repo = s3 ? "s3://tinydock/tests/" + randomUUID() : `oci://127.0.0.1:${port}/tinydock/${randomUUID()}`;
const target = s3 ? repo : repo + ":test";
// Isolate the snapshot cache while retaining the installed emulator.
if (emulatorEngine() === "bochs") process.env.TINYDOCK_BOCHS_DIR = localBochs();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-store-test-"));
const native = path.join(home, "native");
const layout = "oci-layout://" + path.join(home, "layout");

function cli(...args) {
  return execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function testEncrypted(marker, nativeRevision) {
  const key = path.join(home, "private.key");
  const dest = path.join(home, "recovered");
  const encryptedTarget = s3 ? repo : repo + ":sealed";
  cli("keygen", key);
  const pushed = JSON.parse(cli("push-encrypted", native, encryptedTarget, "--key-file", key));
  assert.deepEqual(Object.keys(pushed), ["revision"]);
  const ref = repo + "@" + pushed.revision;
  assert.throws(() => cli("pull-encrypted", encryptedTarget, dest, "--key-file", key), /trusted/);
  assert.throws(() => cli("pull", ref), /Unsupported snapshot format|Unexpected OCI artifact/);
  assert.throws(() => cli("pull-encrypted", repo + "@" + nativeRevision, dest, "--key-file", key),
    /encrypted snapshot index|Unexpected OCI artifact|Oversized encrypted index/);
  assert.ok(!fs.existsSync(dest));
  const result = JSON.parse(cli("pull-encrypted", ref, dest, "--key-file", key));
  assert.equal(result.source, pushed.revision);
  assert.equal(result.revision, JSON.parse(cli("verify", native)).revision);
  for (const name of ["manifest.json", "state", "memory"]) {
    assert.ok(fs.readFileSync(path.join(dest, name)).equals(fs.readFileSync(path.join(native, name))));
  }
  assert.equal(cli("restore", dest, "--exec", "cat /tmp/saved"), marker);
  assert.equal(JSON.parse(cli("inspect", target)).revision, nativeRevision);
  assert.equal(JSON.parse(cli("cache", "du")).count, 0);
  console.log("Encrypted pinned transfer, offline restore and format isolation passed");
}

function testPackedS3(marker, base, basePin) {
  const local = name => path.join(home, name);
  const nativeRevision = JSON.parse(cli("inspect", target)).revision;
  cli("save", local("next"), "--exec", `echo ${marker} >/tmp/saved`);
  const packed = JSON.parse(cli("pack", local("next"), local("related"),
    "--base", base, "--base-digest", basePin));
  const pin = packed.revision;
  const push = (dir, digest) => JSON.parse(cli("push", dir, target, "--pack-digest", digest));
  const first = push(base, basePin);
  assert.equal(first.skippedObjects, 0);
  const pushed = push(local("related"), pin);
  assert.equal(pushed.bytes, packed.newBytes);
  assert.equal(pushed.skippedBytes, packed.sharedBytes);
  const repeated = push(local("related"), pin);
  assert.equal(repeated.bytes, 0);
  assert.equal(repeated.objects, 0);
  assert.equal(repeated.skippedObjects, packed.packs + 1);
  console.log("Packed S3 pushes", JSON.stringify({ firstBytes: first.bytes,
    nextBytes: pushed.bytes, reusedBytes: pushed.skippedBytes, repeatBytes: repeated.bytes }));
  assert.equal(pushed.revision, pin);
  assert.equal(pushed.id, packed.id);
  assert.equal(JSON.parse(cli("inspect", target)).revision, nativeRevision);
  const pinned = target + "@" + pin;
  const started = performance.now();
  const cold = JSON.parse(cli("pull", pinned, "--pack-dir", local("cold")));
  const middle = performance.now();
  const warm = JSON.parse(cli("pull", pinned, "--pack-dir", local("warm"),
    "--base", base, "--base-digest", basePin));
  const end = performance.now();
  assert.equal(cold.bytes, pushed.bytes + pushed.skippedBytes);
  assert.equal(warm.bytes, packed.newBytes);
  assert.equal(warm.sharedBytes, cold.bytes - warm.bytes);
  assert.ok(warm.sharedBytes > 0);
  assert.equal(JSON.parse(cli("verify", cold.path, "--pack-digest", pin)).id, packed.id);
  const forced = JSON.parse(cli("push", local("related"), target, "--pack-digest", pin, "--reupload"));
  assert.equal(forced.bytes, pushed.bytes + pushed.skippedBytes);
  assert.equal(forced.skippedObjects, 0);
  assert.throws(() => cli("pull", pinned, "--pack-dir", cold.path), /Destination exists/);
  console.log("Packed S3 pulls", JSON.stringify({ coldBytes: cold.bytes, warmBytes: warm.bytes,
    coldMs: Math.round(middle - started), warmMs: Math.round(end - middle) }));
  return () => {
    const start = performance.now();
    assert.equal(cli("restore", warm.path, "--pack-digest", pin, "--exec", "cat /tmp/saved"), marker);
    console.log("Offline packed restore in ms", Math.round(performance.now() - start));
  };
}

try {
  const marker = randomUUID();
  cli("save", native, "--exec", `echo ${marker} >/tmp/saved`);
  const copied = JSON.parse(cli("copy", native, layout));
  const pushed = JSON.parse(cli("push", layout, target));
  assert.equal(pushed.id, copied.id);
  assert.equal(pushed.revision, s3 ? copied.source : copied.revision);
  assert.equal(JSON.parse(cli("inspect", target)).revision, pushed.revision);
  testEncrypted(marker, pushed.revision);
  if (provider) {
    const secret = process.env.TINYDOCK_S3_SECRET_ACCESS_KEY;
    process.env.TINYDOCK_S3_SECRET_ACCESS_KEY = "0".repeat(64);
    assert.throws(() => cli("inspect", target), /returned 403/);
    process.env.TINYDOCK_S3_SECRET_ACCESS_KEY = secret;
    console.log(provider, "rejected the incorrect signing key");
  }
  if (s3) {
    // Relabel the same capture. The old pin must remain usable after the prefix moves.
    const file = path.join(native, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, title: "replacement" }));
    const replacement = JSON.parse(cli("push", native, target));
    assert.equal(replacement.id, pushed.id);
    assert.notEqual(replacement.revision, pushed.revision);
    assert.equal(JSON.parse(cli("inspect", target)).revision, replacement.revision);
  }
  const pinned = repo + "@" + pushed.revision;
  const verified = JSON.parse(cli("verify", pinned));
  assert.equal(verified.revision, pushed.revision);
  const pulled = JSON.parse(cli("pull", pinned));
  assert.equal(pulled.id, copied.id);
  const packed = path.join(home, "packed");
  const { revision, id } = JSON.parse(cli("pack", pushed.revision, packed));
  let restorePacked;
  if (s3) {
    restorePacked = testPackedS3(randomUUID(), packed, revision);
    delete process.env.TINYDOCK_S3_ACCESS_KEY_ID;
    delete process.env.TINYDOCK_S3_SECRET_ACCESS_KEY;
  }
  assert.deepEqual(JSON.parse(cli("verify", pushed.revision)), verified);
  assert.equal(JSON.parse(cli("pull", pinned)).cached, true);
  assert.equal(cli("restore", pushed.revision, "--exec", "cat /tmp/saved"), marker);
  assert.equal(id, pushed.id);
  assert.equal(JSON.parse(cli("verify", packed, "--pack-digest", revision)).id, id);
  const { entries, ...usage } = JSON.parse(cli("cache", "ls"));
  assert.equal(usage.count, 1);
  assert.equal(usage.issues, 0);
  assert.equal(entries[0].revision, pushed.revision);
  assert.equal(entries[0].id, pushed.id);
  assert.ok(usage.bytes > verified.verifiedBytes);
  assert.deepEqual(JSON.parse(cli("cache", "du")), usage);
  assert.equal(JSON.parse(cli("inspect", pushed.revision)).revision, pushed.revision);
  fs.appendFileSync(path.join(pulled.path, "memory"), "!");
  assert.throws(() => cli("verify", pushed.revision), /Oversized memory/);
  assert.throws(() => cli("pull", pinned), /Oversized memory/);
  assert.equal(JSON.parse(cli("cache", "ls")).issues, 1);
  assert.equal(JSON.parse(cli("cache", "rm", pushed.revision)).removed, pushed.revision);
  assert.equal(JSON.parse(cli("cache", "du")).count, 0);
  assert.equal(fs.existsSync(pulled.path), false);
  assert.equal(cli("restore", packed, "--pack-digest", revision, "--exec", "cat /tmp/saved"), marker);
  restorePacked?.();
  const file = fs.readdirSync(packed).find(f => f !== revision.slice(7));
  fs.appendFileSync(path.join(packed, file), "!");
  assert.throws(() => cli("restore", packed, "--pack-digest", revision, "--exec", "cat /tmp/saved"),
    /Corrupt pack|Invalid snapshot file size/);
  assert.equal(JSON.parse(cli("verify", native)).id, pushed.id);
  console.log(s3 ? "S3" : "OCI", "snapshot round trip and cache corruption checks passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
