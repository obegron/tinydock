// Exercise the packaged image loader and CLI offline, outside the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(process.argv[2] || "out");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-release-"));
const pkg = path.join(home, "package");
const env = { ...process.env, HOME: home, USERPROFILE: home };
delete env.TINYDOCK_DIST;
const run = (file, args, cwd = home) => execFileSync(file, args, {
  cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 120000,
}).trim();

try {
  const name = run("npm", [
    "pack", "--offline", "--ignore-scripts", "--loglevel=error",
    "--cache", path.join(home, "npm"), "--pack-destination", home,
  ], root);
  run("tar", ["-xzf", name]);
  // The emulator ships as its own tinydock-bochs release, not in the package.
  for (const file of fs.readdirSync(pkg, { recursive: true })) {
    assert.ok(!["bochs.js", "bochs.wasm"].includes(path.basename(file)), "Emulator in npm package: " + file);
  }
  // Use the checkout's locked dependencies without a second registry install.
  fs.symlinkSync(path.join(root, "node_modules"), path.join(pkg, "node_modules"), "dir");
  for (const guide of ["tools/snapshot-probe.md", "docs/oci-snapshots.md", "docs/agents.md"]) {
    assert.ok(fs.statSync(path.join(pkg, guide)).size, guide);
  }
  const { localBochs, resolveDist, RELEASE_URL, BOCHS, IMAGE } = await import(pathToFileURL(path.join(pkg, "lib/dist.mjs")));
  const { version } = JSON.parse(fs.readFileSync(path.join(pkg, "package.json")));
  const bundle = "tinydock-dist-" + IMAGE.version + ".tar.zst";
  const files = new Map();
  // A release that uses the image of an older one knows its checksum.
  for (const file of IMAGE.sha256 ? [bundle] : [bundle, bundle + ".sha256"]) {
    files.set(RELEASE_URL + "/v" + IMAGE.version + "/" + file, path.join(out, file));
  }
  // Seed only the isolated emulator cache from the build step.
  delete env.TINYDOCK_BOCHS_DIR;
  fs.cpSync(localBochs(), path.join(home, ".cache", "tinydock", "bochs", BOCHS.version), { recursive: true });
  // Reject unexpected downloads.
  delete process.env.TINYDOCK_RELEASE_URL;
  globalThis.fetch = async url => {
    const file = files.get(url);
    assert.ok(file, "Unexpected download " + url);
    files.delete(url);
    return new Response(Readable.toWeb(fs.createReadStream(file)));
  };
  await resolveDist({ packageRoot: pkg, version: IMAGE.version, cacheBase: path.join(home, ".cache", "tinydock", "dist") });
  assert.equal(files.size, 0, "Missing release downloads");

  // Bare imports from a consumer, including a file worker launched from -e.
  fs.mkdirSync(path.join(home, "node_modules"));
  fs.symlinkSync(pkg, path.join(home, "node_modules", "tinydock"), "dir");
  const snapshot = (...args) => run(path.join(pkg, "bin/tinydock.mjs"), ["snapshot", ...args]);
  snapshot("save", "./ready", "--no-docker", "--exec", "echo hello >/tmp/marker");
  const { id, revision: native } = JSON.parse(snapshot("verify", "./ready"));
  const cache = path.join(home, ".cache", "tinydock", "snapshots");
  fs.mkdirSync(cache, { recursive: true });
  fs.cpSync(path.join(home, "ready"), path.join(cache, native.slice(7)), { recursive: true });
  snapshot("alias", "cached", native);
  assert.equal(snapshot("restore", "@cached", "--exec", "cat /tmp/marker"), "hello");
  assert.match(id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(snapshot("restore", "./ready", "--exec", "cat /tmp/marker && rm /tmp/marker"), "hello");
  assert.equal(snapshot("restore", "./ready", "--exec", "cat /tmp/marker"), "hello");
  snapshot("keygen", "private.key");
  const sealed = JSON.parse(snapshot("encrypt", "@cached", "sealed", "--key-file", "private.key"));
  snapshot("keygen", "next.key");
  const rotated = JSON.parse(snapshot("rekey", "sealed", "rotated", "--key-file", "private.key",
    "--new-key-file", "next.key", "--digest", sealed.revision));
  assert.notEqual(rotated.revision, sealed.revision);
  const opened = JSON.parse(snapshot("decrypt", "rotated", "opened", "--key-file", "next.key", "--digest", rotated.revision));
  assert.equal(opened.revision, native);
  assert.equal(snapshot("restore", "opened", "--exec", "cat /tmp/marker"), "hello");
  const { revision } = JSON.parse(snapshot("pack", "./ready", "./packed"));
  const packed = ["./packed", "--pack-digest", revision];
  assert.equal(JSON.parse(snapshot("verify", ...packed)).id, id);
  assert.equal(snapshot("restore", ...packed, "--exec", "cat /tmp/marker"), "hello");
  run(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { restore, alias, unalias } from "tinydock/snapshot";
    await alias("demo", "./ready");
    await alias("compact", "./packed", { packDigest: process.argv[1] });
    const { start } = await import("tinydock");
    const plain = await start({ docker: false });
    try { assert.equal((await plain.exec("echo hello")).trim(), "hello"); }
    finally { await plain.close(); }
    for (const ref of ["@demo", "@compact"]) {
      const vm = await restore(ref);
      try { assert.equal((await vm.exec("cat /tmp/marker")).trim(), "hello"); }
      finally { await vm.close(); }
    }
    await unalias("demo");
    await unalias("compact");
  `, revision]);
  console.log("Verified tinydock " + version + " bundle, packaged CLI and independent native and packed restores");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
