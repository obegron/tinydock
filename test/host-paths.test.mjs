import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostPaths } from "../lib/host-paths.mjs";

function map(mapMounts, binds, mounts = []) {
  const config = { HostConfig: { Binds: binds, Mounts: mounts } };
  mapMounts(config);
  return [...config.HostConfig.Binds, ...config.HostConfig.Mounts.map(({ Source }) => Source)];
}

test("bind mounts inside the shared folder use its place in the VM", () => {
  const mapMounts = hostPaths("/home/me/shop", { windows: false });
  assert.deepEqual(map(mapMounts,
    ["/home/me/shop/conf:/etc/app:ro", "/home/me/shop:/src", "/home/me/shopping:/x", "/home/me:/y", "/home/me/shop/..data:/z", "data:/data", "/anonymous"],
    [{ Type: "bind", Source: "/home/me/shop/a b" }, { Type: "volume", Source: "data" }]),
  ["/mnt/host/conf:/etc/app:ro", "/mnt/host:/src", "/home/me/shopping:/x", "/home/me:/y", "/mnt/host/..data:/z", "data:/data", "/anonymous", "/mnt/host/a b", "data"]);
  mapMounts({});
  mapMounts({ HostConfig: { Binds: null } });
});

test("Windows paths are translated with their drive letter", () => {
  const mapMounts = hostPaths("C:\\Users\\me\\shop", { windows: true });
  assert.deepEqual(map(mapMounts,
    ["C:\\Users\\me\\shop\\conf:/etc/app:rw", "c:/users/me/shop/x:/x", "D:\\other:/y", "C:\\Users\\me\\shop:/src", "data:/data", "/var/run/docker.sock:/s"],
    [{ Type: "bind", Source: "C:\\Users\\me\\shop\\a\\b" }]),
  ["/mnt/host/conf:/etc/app:rw", "/mnt/host/x:/x", "D:\\other:/y", "/mnt/host:/src", "data:/data", "/var/run/docker.sock:/s", "/mnt/host/a/b"]);
});

test("a folder that the VM cannot see is refused", { skip: process.platform === "win32" }, t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".td-paths-")));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, "real"));
  fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
  const mapMounts = hostPaths(path.join(dir, "link"));
  assert.deepEqual(map(mapMounts, [`${dir}/link/a:/a`, `${dir}/real/a:/b`]), ["/mnt/host/a:/a", "/mnt/host/a:/b"]);
  const mount = (...Binds) => mapMounts({ HostConfig: { Binds } });
  assert.equal(mount("/etc/hosts:/h", "/missing:/m", "/var/run/docker.sock:/s", `${dir}/link/a:/a`), undefined);
  assert.match(mount("data:/d", `${dir}:/x`), /cannot see it\. Only .*link is shared: start tinydock with --share/);
  assert.match(hostPaths()({ HostConfig: { Mounts: [{ Type: "bind", Source: dir }] } }), /Nothing is shared yet/);
});

test("Docker's socket is the one in the VM, also when the shared folder contains one", () => {
  const mapMounts = hostPaths("/", { windows: false });
  const config = { HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", "/srv:/srv"], Mounts: [{ Type: "bind", Source: "/run/docker.sock" }] } };
  mapMounts(config);
  assert.deepEqual(config.HostConfig.Binds, ["/var/run/docker.sock:/var/run/docker.sock", "/mnt/host/srv:/srv"]);
  assert.equal(config.HostConfig.Mounts[0].Source, "/run/docker.sock");
});
