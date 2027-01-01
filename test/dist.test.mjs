import { freePort } from "../lib/relay.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BOCHS_FILES, checkEmulator, IMAGE, localDist, resolveDist } from "../lib/dist.mjs";
import { chooseDiskDriver } from "../lib/disk.mjs";

test("Bochs is the only emulator and a leftover JSLinux setting fails loudly", () => {
  checkEmulator({});
  checkEmulator({ TINYDOCK_EMULATOR: "bochs" });
  assert.throws(() => checkEmulator({ TINYDOCK_EMULATOR: "jslinux" }), /only runs on Bochs/);
});

test("offline image lookup uses the package build or the exact release cache", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-dist-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { packageRoot: root, version: "2.0.0", cacheBase: path.join(root, "cache") };
  const cached = path.join(options.cacheBase, options.version);
  const build = path.join(root, "dist");
  function image(dir) {
    fs.mkdirSync(path.join(dir, "rootfs"), { recursive: true });
    for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head"]) fs.writeFileSync(path.join(dir, name), "");
  }
  image(path.join(options.cacheBase, "1.0.0"));
  fs.mkdirSync(build);
  assert.equal(localDist(options), cached);
  assert.equal(fs.existsSync(cached), false);
  image(cached);
  assert.equal(await resolveDist(options), cached);
  image(build);
  assert.equal(localDist(options), build);
  assert.equal(await resolveDist(options), build);
  assert.equal(localDist({ ...options, explicit: cached }), cached);
  await assert.rejects(resolveDist({ ...options, explicit: path.join(root, "missing") }), /no tinydock image/);
});

test("a changed VM image gets the version of the coming release", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const files = ["build.sh", "kernel/9p-cache.patch", "kernel/cpuset-up.patch", "kernel/netfs-append.patch", "kernel/tinydock.config", "tools/tar2vfsync.py", ...fs.readdirSync(path.join(root, "rootfs")).sort().map(name => "rootfs/" + name)];
  const hash = createHash("sha256");
  // Git on Windows can change the line ends.
  for (const file of files) hash.update(JSON.stringify([file, fs.readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n")]));
  assert.equal(hash.digest("hex"), IMAGE.inputs, "The VM image has changed. Update IMAGE in lib/dist.mjs");
  // Only the release that builds an image cannot know its checksum.
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
  if (IMAGE.version !== version) assert.match(IMAGE.sha256 ?? "", /^[0-9a-f]{64}$/, `Set IMAGE.sha256 to the checksum of the image of v${IMAGE.version}`);
});

test("the VM image must have the checksum that this version knows", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-pin-")), asked = [], { fetch } = globalThis, { TINYDOCK_RELEASE_URL: url } = process.env;
  delete process.env.TINYDOCK_RELEASE_URL;
  t.after(() => { globalThis.fetch = fetch; if (url !== undefined) process.env.TINYDOCK_RELEASE_URL = url; fs.rmSync(root, { recursive: true, force: true }); });
  const bytes = Buffer.from("another image"), sum = createHash("sha256").update(bytes).digest("hex");
  globalThis.fetch = async address => { asked.push(String(address)); return new Response(/sha256$/.test(address) ? sum : bytes); };
  if (!IMAGE.sha256) return t.skip("this release builds its image");
  await assert.rejects(resolveDist({ packageRoot: root, version: IMAGE.version, cacheBase: path.join(root, "cache") }), new RegExp(`checksum mismatch .got ${sum}, want ${IMAGE.sha256}`));
  assert.deepEqual(asked.map(address => address.split("/").at(-1)), [`tinydock-dist-${IMAGE.version}.tar.zst`]);
});

test("snapshot --dist overrides TINYDOCK_DIST and reports a missing image", () => {
  const cli = path.resolve(import.meta.dirname, "../bin/tinydock.mjs");
  const result = spawnSync(process.execPath, [cli, "snapshot", "save", "unused", "--dist", "missing-image"], {
    encoding: "utf8", env: { ...process.env, TINYDOCK_DIST: "other-image" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing-image has no tinydock image/);
  assert.match(spawnSync(process.execPath, [cli, "snapshot", "restore", "saved", "--", "npm", "test"], { encoding: "utf8" }).stderr, /tinydock snapshot test DIR -- COMMAND/);
});

test("the Bochs emulator comes from TINYDOCK_BOCHS_DIR or the pinned, verified release", async t => {
  const { resolveBochs } = await import("../lib/dist.mjs");
  const http = await import("node:http");
  const zlib = await import("node:zlib");
  const crypto = await import("node:crypto");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-bochs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ["bochs.js", "bochs.wasm", "BIOS-bochs-latest", "VGABIOS-lgpl-latest", "tdboot.img"];
  const pkg = path.join(root, "src", "tinydock-bochs");
  fs.mkdirSync(pkg, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(pkg, f), f);
  // Build the ustar archive here: Wine and minimal hosts have no tar.
  const archive = zlib.zstdCompressSync(ustar(files.map(f => ["tinydock-bochs/" + f, fs.readFileSync(path.join(pkg, f))])));
  const sha256 = crypto.createHash("sha256").update(archive).digest("hex");
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    if (req.url === "/v9.9.9/tinydock-bochs-9.9.9.tar.zst") res.end(archive);
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const cacheBase = path.join(root, "cache");

  await assert.rejects(resolveBochs({ env: {}, cacheBase, release: { version: "9.9.9", url, sha256: "0".repeat(64) } }),
    /checksum mismatch/);
  assert.equal(fs.existsSync(path.join(cacheBase, "9.9.9")), false);

  const release = { version: "9.9.9", url, sha256 };
  const dir = await resolveBochs({ env: {}, cacheBase, release });
  assert.equal(dir, path.join(cacheBase, "9.9.9"));
  for (const f of files) assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), f);
  const before = requests;
  assert.equal(await resolveBochs({ env: {}, cacheBase, release }), dir);
  assert.equal(requests, before, "a cached build is not downloaded again");

  assert.equal(await resolveBochs({ env: { TINYDOCK_BOCHS_DIR: pkg }, cacheBase, release }), pkg);
  await assert.rejects(resolveBochs({ env: { TINYDOCK_BOCHS_DIR: root }, cacheBase, release }), /no tinydock-bochs build/);
});

test("the default disk driver is virtio-blk and falls back to NBD on older builds", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-driver-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (cfg, js) => {
    fs.writeFileSync(path.join(dir, "tinydock.cfg"), cfg);
    fs.writeFileSync(path.join(dir, "bochs.js"), js);
  };
  write("{ virtio_blk: 1, }", "Module._td_block_abi");
  assert.deepEqual(chooseDiskDriver(undefined, dir, dir), { virtio: true });
  assert.deepEqual(chooseDiskDriver("nbd", dir, dir), { virtio: false });
  write("{ }", "Module._td_block_abi");
  const old = chooseDiskDriver(undefined, dir, dir);
  assert.equal(old.virtio, false);
  assert.match(old.note, /NBD.*guest image built with virtio-blk/);
  assert.throws(() => chooseDiskDriver("virtio", dir, dir), /guest image built with virtio-blk/);
  write("{ virtio_blk: 1, }", "");
  assert.match(chooseDiskDriver(undefined, dir, dir).note, /tinydock-bochs build with virtio-blk/);
});

test("virtio rejects incompatible builds before creating the image", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-virtio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "rootfs"));
  for (const name of [...BOCHS_FILES, "kernel-tinydock.bin", "rootfs/head", "tinydock.cfg"]) {
    fs.writeFileSync(path.join(dir, name), "");
  }
  const disk = path.join(dir, "new.img");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, TINYDOCK_BOCHS_DIR: dir, TINYDOCK_EMULATOR: "bochs" };
  for (const message of [/guest image built with virtio-blk/, /tinydock-bochs build with virtio-blk/]) {
    const result = spawnSync(process.execPath, ["bin/tinydock.mjs", "--dist", dir,
      "--disk", disk, "--disk-driver", "virtio", "--port", String(await freePort())], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.ok(!fs.existsSync(disk));
    fs.writeFileSync(path.join(dir, "tinydock.cfg"), "{ virtio_blk: 1, }");
  }
});

// A minimal ustar writer for regular files.
function ustar(entries) {
  const blocks = [];
  for (const [name, data] of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0" + "00", 257);
    let sum = 0; for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
