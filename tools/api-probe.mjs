// Exercise the public package entry point without a registry or host Docker.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localBochs } from "../lib/dist.mjs";
import { start } from "tinydock";
import { save, restore, alias, aliases, unalias } from "tinydock/snapshot";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "td-api-"));
process.env.TINYDOCK_BOCHS_DIR = localBochs(); // the new home has none
process.env.HOME = process.env.USERPROFILE = home;
const dir = path.join(home, "ready");
const docker = process.argv.includes("--docker");
const listeners = process.listenerCount("SIGINT");
try {
  if (!docker) {
    await assert.rejects(save(dir, { docker: false, exec: "exit 5" }), { exitCode: 5 });
    const failure = [];
    await assert.rejects(save(dir, {
      docker: false,
      exec: "td_progress waiting; echo confidential; sleep 40",
      setupTimeoutMs: 3000, onTiming: event => failure.push(event),
    }), { name: "TimeoutError", phase: "setup", message: /last marker waiting/ });
    assert.equal(failure.at(-1).status, "error");
    assert.ok(!JSON.stringify(failure).includes("confidential"));
    assert.ok(!fs.existsSync(dir));
  }
  if (!docker) {
    // Plain Linux with a disk is the same computer after a restart.
    const disk = path.join(home, "linux.img"), options = { docker: false, disk, diskSize: "1G" };
    const first = await start(options);
    try {
      await first.exec("echo mine > /root/file; echo 1 > /etc/setting; printf '#!/bin/sh\necho runs' > /usr/bin/tool; chmod +x /usr/bin/tool; rm /etc/motd");
      const begin = performance.now();
      await first.checkpoint(); // does not wait for connections that have ended
      assert.ok(performance.now() - begin < 15000);
      await first.exec("rm /root/file");
      await first.reset();
    } finally { await first.close(); }
    const second = await start(options);
    try {
      assert.equal(await second.exec("cat /root/file /etc/setting; tool; ls /etc/motd 2>/dev/null; stat -c %a /root"), "mine\n1\nruns\n700\n");
      await second.exec("grep nameserver /etc/resolv.conf");
    } finally { await second.close(); }
  }
  const startup = new AbortController();
  const boot = save(dir, { docker, signal: startup.signal });
  startup.abort();
  await assert.rejects(boot, { name: "AbortError" });
  assert.ok(!fs.existsSync(dir));
  const phases = [];
  const saved = await save(dir, {
    docker, log() { throw new Error("broken sink"); },
    onTiming(event) { if (event.status === "done") phases.push(event.phase); },
    exec: "echo hello >/tmp/marker; echo ready",
  });
  assert.deepEqual(phases.slice(-4), ["boot", "setup", "capture", "shutdown"]);
  assert.equal(saved.output.trim(), "ready");
  assert.equal(saved.path, dir);
  const { heap } = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json")));
  const entry = await alias("demo", saved.path);
  assert.deepEqual(await aliases(), [entry]);
  let stopped;
  await assert.rejects(restore(saved.path, { waitForReady({ signal }) {
    stopped = signal;
    throw new Error("readiness failed");
  } }), /readiness failed/);
  assert.ok(stopped.aborted);
  for (const ref of ["@demo", saved.path]) {
    const controller = new AbortController();
    phases.length = 0;
    const profiles = [];
    const vm = await restore(ref, {
      signal: controller.signal,
      onTiming(event) {
        if (event.status === "done") phases.push(event.phase);
        if (event.decode) profiles.push(event);
      },
      async waitForReady({ exec }) {
        const before = Date.now();
        const seconds = Number(await exec("test -f /tmp/marker && date -u +%s"));
        // The guest date command has whole-second resolution.
        assert.ok(seconds * 1000 >= before - 3000 && seconds * 1000 <= Date.now() + 1000,
          "Guest wall clock should follow the host after restore");
        await exec("tdio clock 20");
      },
    });
    try {
      assert.deepEqual(phases, ["prepare", ...(docker ? ["relay"] : []),
        "worker-start", "decode", "resume", "guest-clock",
        ...(docker ? ["network", "docker-api", "port-forwarding"] : []), "application-ready"]);
      assert.equal(profiles.length, 1);
      const [{ phase, status, decode }] = profiles;
      assert.equal(phase, "decode");
      assert.equal(status, "done");
      assert.equal(decode.copiedBytes + decode.skippedBytes, heap);
      const total = Object.values(decode.partsMs).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(total - decode.durationMs) < 1);
      assert.equal((await vm.exec("cat /tmp/marker && rm /tmp/marker")).trim(), "hello");
      await assert.rejects(vm.exec("echo whoops; exit 7"), { exitCode: 7, output: /whoops/ });
      assert.equal((await vm.exec("echo ok")).trim(), "ok");
      if (ref === "@demo") {
        // The agent must keep polling while another shell is still running.
        // Each job gets its own script, environment and output file.
        const jobs = await Promise.all([
          vm.exec("export ONLY_HERE=1\nwhile [ ! -f /tmp/release ]; do sleep 0.1; done\necho first"),
          vm.exec("touch /tmp/release\necho second >&2\ntest -z \"$ONLY_HERE\""),
          vm.exec("#" + "x".repeat(150000) + "\nprintf third"),
        ]);
        assert.deepEqual(jobs, ["first\n", "second\n", "third"]);
        assert.equal(await vm.exec("head -c 131073 /dev/zero"), "\0".repeat(131073));
        await assert.rejects(vm.exec("kill -TERM $$"), { exitCode: 143 });
      }
      if (docker) {
        const res = await fetch(vm.dockerHost.replace("tcp:", "http:") + "/_ping");
        assert.equal(await res.text(), "OK");
      } else assert.equal(vm.dockerHost, undefined);
      if (ref === "@demo") {
        const pending = assert.rejects(vm.exec("sleep 30"), { name: "AbortError" });
        controller.abort();
        await pending;
        assert.equal(await vm.closed, controller.signal.reason);
      }
    } finally { await Promise.all([vm.close(), vm.close()]); }
    await assert.rejects(vm.exec("echo late"), /closed|abort/i);
  }
  assert.deepEqual(await unalias("demo"), entry);
  assert.ok(fs.existsSync(dir));
  // Corrupt the first Zstd frame in this disposable capture. No guest
  // callback or guest Ethernet setup may run after an asynchronous decode failure.
  const fd = fs.openSync(path.join(dir, "memory"), "r+");
  try { fs.writeSync(fd, Buffer.alloc(4), 0, 4, 4); }
  finally { fs.closeSync(fd); }
  const failed = [];
  await assert.rejects(restore(dir, { onTiming(event) {
    if (event.status === "start") failed.push(event.phase);
  } }), /Unknown frame descriptor/);
  assert.equal(failed.at(-1), "decode");
  assert.equal(process.listenerCount("SIGINT"), listeners);
  console.log("API restore, isolation, failed commands, abort and shutdown passed");
} finally { fs.rmSync(home, { recursive: true, force: true }); }
