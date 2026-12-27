// Some sandboxes forbid Unix sockets, but not ports of this computer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { lockDisk } from "../lib/disk.mjs";
import { register, request, running } from "../lib/registry.mjs";

const forbidden = () => Object.assign(new Error("listen EPERM: operation not permitted"), { code: "EPERM" });
function sandbox(t) {
  const { listen } = net.Server.prototype, { connect } = net;
  t.mock.method(net.Server.prototype, "listen", function (where, ...rest) {
    if (typeof where !== "string") return listen.call(this, where, ...rest);
    process.nextTick(() => this.emit("error", forbidden()));
    return this;
  });
  t.mock.method(net, "connect", (where, ...rest) => {
    if (typeof where !== "string") return connect(where, ...rest);
    const socket = new net.Socket();
    process.nextTick(() => socket.destroy(forbidden()));
    return socket;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-strict-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("without Unix sockets, a VM is found by a port and a key", async t => {
  const dir = sandbox(t), info = () => ({ type: "vm", vms: [{ state: "ready" }] });
  const session = async () => net.connect(echo.address().port, "127.0.0.1");
  const echo = net.createServer(socket => socket.pipe(socket)).listen(0, "127.0.0.1");
  t.after(() => echo.close());
  const entry = await register({ info, session, dir, name: "lab", actions: { double: ({ n }) => ({ n: n * 2 }) } });
  const [found] = await running(dir);
  assert.equal(found.name, "lab");
  assert.equal((await request(found, "/double?n=4", { method: "POST" })).n, 8);
  const socket = await request(found, "/exec", { upgrade: true });
  socket.write("hello");
  assert.equal(String((await new Promise(resolve => socket.once("data", resolve)))), "hello");
  socket.destroy();
  const { port, key } = found.socket, ask = (headers, more) => new Promise(resolve => http.get({ host: "127.0.0.1", port, path: "/info", headers, agent: false, ...more }, res => { res.resume(); resolve(res.statusCode); }).on("error", () => resolve("closed")));
  assert.equal(await ask({ "x-tinydock-key": key }), 200);
  assert.equal(await ask({}), 403);
  assert.equal(await ask({ "x-tinydock-key": "0".repeat(key.length) }), 403);
  assert.equal(await ask({ Connection: "Upgrade", Upgrade: "tinydock" }), "closed");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "lab.json")).mode & 0o077, 0, "only this user can read the key");
  entry.close();
  assert.deepEqual(await running(dir), []);
});

test("without Unix sockets, a disk is still for one VM only", async t => {
  const dir = sandbox(t), file = path.join(dir, "disk.img");
  fs.writeFileSync(file, "x");
  const disk = { path: file, fd: fs.openSync(file) };
  t.after(() => fs.closeSync(disk.fd));
  const first = await lockDisk(disk);
  await assert.rejects(lockDisk(disk), { code: "EBUSY" });
  await assert.rejects(lockDisk(disk, { shared: true }), { code: "EBUSY" });
  first.close();
  const readers = [await lockDisk(disk, { shared: true }), await lockDisk(disk, { shared: true })];
  await assert.rejects(lockDisk(disk), { code: "EBUSY" });
  for (const reader of readers) reader.close();
  // One that was killed leaves its file behind.
  const { dev, ino } = fs.fstatSync(disk.fd, { bigint: true });
  fs.writeFileSync(path.join(os.tmpdir(), `tinydock-${dev}-${ino}.lock`), String(2 ** 22 + 1));
  (await lockDisk(disk)).close();
});
