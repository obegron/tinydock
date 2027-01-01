import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BOCHS_FILES } from "../lib/dist.mjs";
import { Relay } from "../lib/relay.mjs";
import { startVM } from "../lib/start-vm.mjs";
import { VM } from "../lib/vm.mjs";

test("a VM gives everything back when one step of its end fails", async t => {
  // Stand-ins for the VM image, the emulator, the relay and the VM itself
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-start-")), before = { ...process.env }, did = [];
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  for (const file of BOCHS_FILES) write("bochs/" + file, "_td_block_abi");
  for (const file of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", "rootfs/files/1"]) write(file, "virtio_blk: 1,");
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, TINYDOCK_BOCHS_DIR: path.join(dir, "bochs") });
  t.after(() => { for (const key of ["HOME", "USERPROFILE", "TINYDOCK_BOCHS_DIR"]) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(Relay.prototype, "start", async function () { return this; });
  t.mock.method(Relay.prototype, "stop", async () => { did.push("relay"); });
  t.mock.method(VM.prototype, "start", function () { this.opts.disk.used = true; this.info = { data: "disk" }; this.ready = Promise.resolve(this.info); this.links = { ready() {}, close() {} }; });
  t.mock.method(VM.prototype, "run", async () => ({ rc: 0, output: "" }));
  let crash;
  t.mock.method(VM.prototype, "terminate", async () => { if (crash === "terminate") throw new Error("terminate failed"); });
  const vms = () => fs.readdirSync(path.join(dir, ".tinydock", "vms")).filter(name => name.startsWith("closing"));
  for (const what of ["terminate", "fsyncSync", "closeSync"]) {
    const vm = await startVM({ docker: false, name: "closing", dist: dir, disk: path.join(dir, what + ".img"), diskSize: "64M" });
    assert.ok(vms().length);
    crash = what;
    const real = fs[what], mock = real && t.mock.method(fs, what, fd => {
      const disk = fs.fstatSync(fd).size === 64 << 20;
      real(fd);
      if (disk) throw new Error(`${what} failed`);
    });
    try { await assert.rejects(vm.close(), { message: `${what} failed` }); } finally { mock?.mock.restore(); }
    assert.equal((await vm.closed).message, `${what} failed`);
    assert.deepEqual([did.splice(0), vms()], [["relay"], []]);
  }
});
