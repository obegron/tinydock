import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import test from "node:test";
import { runSession } from "../lib/exec.mjs";
import { frame } from "../lib/session.mjs";
import { shutDownGuest } from "../lib/shutdown.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";

test("a shutdown that the guest could not finish is a failure", async () => {
  const vm = (rc, output) => ({ run: async script => { assert.match(script, /^td-shutdown/); return { rc, output }; } });
  assert.equal(await shutDownGuest(vm(0, "data disk unmounted\n")), "data disk unmounted");
  await assert.rejects(shutDownGuest(vm(1, "one\nthe disk is still in use\n")), { message: "the disk is still in use" });
  await assert.rejects(shutDownGuest(vm(137, "")), /137/);
  await assert.rejects(shutDownGuest({ run: () => new Promise(() => {}) }, 20), /too long/);
});

// Its owner removes a new disk that was never formatted, and learns that from this object.
test("a VM marks the disk of its owner as used", () => {
  const disk = { fd: 1, size: 4096, path: "/a.img", fresh: true };
  const vm = new SnapshotVM({ distDir: "/dist", netUrl: "ws://x", disk, manifest: { docker: true, mem: 512 } });
  vm._onMessage({ type: "agent-hello", info: { data: "disk" } });
  assert.equal(disk.used, true);
});

test("a slow reader gets everything, with one listener", async () => {
  const got = [], output = new Writable({ highWaterMark: 1, write(chunk, encoding, done) { got.push(chunk.toString()); setImmediate(done); } });
  let paused = 0, resumed = 0;
  const socket = Object.assign(new EventEmitter(), { writable: true, write: () => true, pause() { paused++; }, resume() { resumed++; }, end() {} });
  const result = runSession(socket, { args: ["echo"], output, tty: false });
  socket.emit("data", Buffer.concat(Array.from({ length: 20 }, (_, i) => frame("O", `${i} `))));
  assert.equal(output.listenerCount("drain"), 1);
  await new Promise(resolve => output.once("drain", resolve));
  assert.deepEqual([paused, resumed], [1, 1]);
  socket.emit("data", frame("X", Buffer.alloc(4)));
  socket.emit("close");
  assert.equal(await result, 0);
  assert.equal(got.join(""), Array.from({ length: 20 }, (_, i) => `${i} `).join(""));
});
