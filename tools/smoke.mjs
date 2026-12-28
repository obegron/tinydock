// Exercise a real image without pulling any containers or using host Docker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { localBochs } from "../lib/dist.mjs";
import { freePort } from "../lib/relay.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-smoke-"));
const share = path.join(home, "share");
const crossDisk = process.argv.includes("--cross-disk");
const payload = randomBytes((crossDisk ? 2048 : 256) * 1024 + 17);
const disk = path.join(home, "data.img");
const env = { ...process.env, HOME: home, USERPROFILE: home };
env.TINYDOCK_BOCHS_DIR = localBochs();
delete env.TERM; // as in CI and cron
const args = ["bin/tinydock.mjs", "--dist", process.argv.slice(2).find(a => !a.startsWith("--")) || "dist",
  "--share", share, "--disk", disk, "--disk-size", crossDisk ? "5G" : "1G", "-v"];
env.TINYDOCK_DIST = path.resolve(args[2]); // for start, which has no option for it

async function boot(docker, driver) {
  const port = await freePort();
  const child = spawn(process.execPath, [...args, "--shell", "--disk-driver", driver, "--port", String(port), ...(docker ? [] : ["--no-docker"])], {
    env, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  let output = "", messages = "";
  child.stderr.on("data", chunk => { messages = (messages + chunk).slice(-4096); });
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-4096); });
  const device = driver === "virtio" ? "vda" : "nbd0";
  const checkMount = `grep -q '^/dev/${device} /mnt/data ' /proc/mounts`;
  let ready = false, unmounted = false;
  try {
    for await (const line of createInterface({ input: child.stderr })) {
      console.error(line);
      if (line.includes("data disk unmounted")) unmounted = true;
      if (!line.includes("ready in ")) continue;
      ready = true;
      if (docker) {
        const res = await fetch(`http://127.0.0.1:${port}/_ping`, { signal: AbortSignal.timeout(10000) });
        assert.equal(await res.text(), "OK");
        const version = await fetch(`http://127.0.0.1:${port}/version`, { signal: AbortSignal.timeout(10000) });
        assert.equal(line.match(/Docker ([^,]+),/)?.[1], (await version.json()).Version);
        // Exercise both out-of-band response replacement and normal writes
        // over a previously executed file on the 9p root.
        child.stdin.write([
          checkMount,
          // Ctrl-C and Ctrl-\\ reach the programs that a shell starts.
          "grep -q '^SigIgn:.*[0189]$' /proc/self/status",
          "tdio get clock .td/check", "a=$(cat /.td/check)", "sleep 0.1",
          "tdio get clock .td/check", "b=$(cat /.td/check)", 'test "$a" -lt "$b"',
          "cp /bin/busybox /.td/true", "/.td/true",
          "echo '#!/bin/sh' >/.td/true", "echo 'echo updated' >>/.td/true",
          'test "$( /.td/true )" = updated',
          "cp /mnt/host/input /mnt/data/marker",
        ].join(" && ") + "; exit\n");
      } else {
        const other = spawnSync(process.execPath, [...args, "--no-docker"], { env, encoding: "utf8", timeout: 10000 });
        assert.equal(other.status, 1);
        assert.match(other.stderr, /already in use/);
        child.stdin.write(`${checkMount} && cp /mnt/data/marker /mnt/host/output; exit\n`);
      }
    }
    assert.equal((await exited)[0], 0);
    assert.ok(ready);
    assert.ok(unmounted, "Data disk did not unmount cleanly");
    if (!docker) {
      const file = path.join(share, "output");
      assert.ok(fs.existsSync(file) && fs.readFileSync(file).equals(payload), "Disk or share data changed");
    }
  } catch (error) {
    // It may have ended on its own. The loop above did not read why.
    await Promise.race([exited, sleep(2000)]);
    console.error(`${output}\n--- last messages, ${child.exitCode === null ? "still running" : `exit code ${child.exitCode}`}:\n${messages}`);
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

// A VM in the background, with the commands that find it by its name
function background() {
  const run = (...command) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["bin/tinydock.mjs", ...command], { env, encoding: "utf8", timeout: 60000 });
    assert.equal(status, 0, `${command.join(" ")}: ${stderr}`);
    return stdout;
  };
  try {
    run("--detach", "--no-docker", "--name", "smoke", "--dist", args[2], "--disk", disk, "--share", share);
    // The shared folder does what a disk does.
    fs.copyFileSync("tools/file-ops.sh", path.join(share, "ops.sh"));
    const [onDisk, shared] = ["/mnt/data", "/mnt/host"].map(folder => run("exec", `sh /mnt/host/ops.sh ${folder}`));
    assert.match(onDisk, /^shorter: 21 .*\n/);
    assert.equal(shared, onDisk);
    assert.match(run("exec", "curl --version; cat /etc/hosts"), /^curl [^]*^127\.0\.0\.1 localhost [^]*^::1 ip6-localhost$/m);
    assert.deepEqual(JSON.parse(run("list", "--json")).map(({ name }) => name), ["smoke"]);
    assert.match(run("exec", "--", "grep", "SigIgn", "/proc/self/status"), /[0189]\n$/);
    // The command begins when the trace does, so the file that it asks for is seen.
    const pid = run("exec", "(while :; do cat /mnt/data/asked 2>/dev/null; sleep 0.2; done) >/dev/null 2>&1 & echo $!").trim();
    const code = 'setTimeout(() => process.exit(0), 1500)';
    assert.match(run("trace", "--pid", pid, "--errors", "--", process.execPath, "-e", code), /open\("\/mnt\/data\/asked".* ENOENT/);
    run("exec", "kill " + pid);
    // The last one of a chain is the one that sleeps.
    const waiter = run("exec", "(flock /mnt/data/lock sleep 60 & sleep 0.5; flock /mnt/data/lock true & echo $!) 2>/dev/null </dev/null | head -1; sleep 0.5").trim();
    assert.match(run("why", waiter), /a lock on \/mnt\/data\/lock\. This one has it:[^]* sleep 60\n +it sleeps by itself/);
    // Text on the screen that no one sees once overwrote memory of the emulator,
    // and no program could start after that.
    for (let i = 0; i < 3; i++) run("exec", "for i in $(seq 300); do echo line $i of a long text; done > /dev/tty1; printf '\\033c\\033[3J' > /dev/tty0");
    assert.match(run("exec", "cat /etc/alpine-release"), /^3\./);
    // Packets are seen from outside, with what a filter lets through. Linux looks for IPv6 routers at any time.
    const packets = run("capture", "--json", "ip and icmp", "-c", "2", "--", process.execPath, "bin/tinydock.mjs", "exec", "ping -c1 10.0.2.2").trim().split("\n").map(JSON.parse);
    assert.deepEqual(packets.map(({ info }) => info), ["ping", "ping answer"]);
  } finally { run("stop", "smoke"); }
  // A kernel that cannot start says why, from outside.
  const broken = spawnSync(process.execPath, ["bin/tinydock.mjs", "--no-docker", "--boot-log", "--kernel-args", "root=nothing rootfstype=ext4", "--", process.execPath, "-v"], { env, encoding: "utf8", timeout: 60000 });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /Linux version [^]*the kernel stopped: VFS: Unable to mount root/);
  run("--detach", "--no-docker", "--name", "sink", "--dist", args[2], "--network", "sink");
  try {
    const sent = run("sink", "--json", "--", process.execPath, "bin/tinydock.mjs", "exec", "--vm", "sink", "wget -T 5 -qO- --post-data=k=1 https://pay.example/x").trim().split("\n").map(JSON.parse).at(-1);
    assert.deepEqual([sent.protocol, sent.method, sent.host, sent.path, sent.data], ["https", "POST", "pay.example", "/x", "k=1"]);
    const answers = path.join(home, "mock.json");
    fs.writeFileSync(answers, JSON.stringify({ "https://pay.example/*": [{ status: 503 }, { json: { paid: true } }] }));
    run("mock", "--vm", "sink", answers);
    run("checkpoint", "--vm", "sink");
    const twice = "wget -T 5 -qO- https://pay.example/x; wget -T 5 -qO- https://pay.example/x; touch /root/new; true";
    for (let i = 0; i < 2; i++) {
      assert.match(run("exec", "--vm", "sink", twice), /\{"paid":true\}/);
      assert.deepEqual(JSON.parse(run("diff", "--vm", "sink", "--json")).changes.map(({ change, name }) => `${change} ${name}`), ["added /root/new"]);
      run("reset", "--vm", "sink");
    }
    assert.deepEqual(JSON.parse(run("diff", "--vm", "sink", "--json")).changes, []);
    run("exec", "--vm", "sink", "touch /root/one");
    run("checkpoint", "one", "--vm", "sink");
    run("exec", "--vm", "sink", "touch /root/two");
    run("checkpoint", "two", "--vm", "sink");
    for (const [name, files] of [["one", "one"], ["two", "one two"], ["one", "one"]]) {
      run("reset", name, "--vm", "sink");
      assert.equal(run("exec", "--vm", "sink", "cd /root; echo $(ls one two 2>/dev/null)").trim(), files);
    }
    assert.deepEqual(JSON.parse(run("diff", "one", "two", "--vm", "sink", "--json")).changes.map(({ change, name }) => `${change} ${name}`), ["added /root/two"]);
    // A program that has all ports does not lock us out.
    run("exec", "--vm", "sink", "(sleep 1; echo 60000 60000 >/proc/sys/net/ipv4/ip_local_port_range; exec nc -l -p 60000) </dev/null >/dev/null 2>&1 & sleep 3");
    assert.match(run("exec", "--vm", "sink", "tdio exec 0123456789abcdef 2>&1; cat /proc/sys/net/ipv4/ip_local_port_range"), /Address in use\n60000\s60000/);
  } finally { run("stop", "sink"); }
  // Beside other rules, only the hosts in the file are answered.
  const some = path.join(home, "some.json");
  fs.writeFileSync(some, JSON.stringify({ "pay.example": "mine" }));
  run("--detach", "--no-docker", "--name", "some", "--dist", args[2], "--mock", some, "--network", "none");
  const both = ["exec", "--vm", "some", "wget -T 5 -qO- https://pay.example/x; wget -T 5 -qO- https://other.example/ 2>&1 || echo refused"];
  try {
    assert.match(run(...both), /mine.*refused/s);
    run("network", "--vm", "some", "sink");
    assert.match(run(...both), /mine.*ok/s);
    run("network", "--vm", "some", "public,silent");
    assert.match(run("exec", "--vm", "some", "wget -T 2 -O- http://10.99.99.99/ 2>&1 || true"), /timed out/);
  }
  finally { run("stop", "some"); }
  // The lessons that need no image
  for (const number of ["4", "5"]) assert.match(run("learn", number, "--play"), /is done/);
  // Two VMs that reach each other, one of them without the internet
  for (const [name, ...more] of [["office", "--network", "none"], ["center"]]) run("--detach", "--no-docker", "--name", name, "--dist", args[2], ...more);
  try {
    run("exec", "--vm", "center", "(while :; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\nhello' | nc -l -p 80; done) >/dev/null 2>&1 </dev/null &");
    const ask = () => run("exec", "--vm", "office", "curl -s -m 5 http://center/ || echo nothing").trim();
    run("link", "office", "center");
    assert.equal(ask(), "hello");
    run("link", "office", "center", "--ports", "443");
    assert.equal(ask(), "nothing");
    run("link", "center", "office", "--network", "100ms");
    assert.ok(Number(/= [\d.]+\/([\d.]+)/.exec(run("exec", "--vm", "office", "ping -c 3 center"))[1]) >= 100);
    run("checkpoint", "--linked", "--vm", "office");
    run("exec", "--vm", "center", "touch /root/new");
    run("reset", "--linked", "--vm", "office");
    assert.match(run("exec", "--vm", "center", "ls /root/new 2>&1 || true"), /No such file/);
    assert.equal(ask(), "hello");
    run("link", "office", "center", "--off");
    assert.equal(ask(), "nothing");
  } finally { for (const name of ["office", "center"]) run("stop", name); }
  run("start", "smoke");
  try { run("exec", "test -s /mnt/data/marker"); } finally { run("stop", "smoke"); }
  assert.deepEqual(JSON.parse(run("list", "--json")), []);
}

try {
  fs.mkdirSync(share);
  fs.writeFileSync(path.join(share, "input"), payload);
  if (crossDisk) {
    await boot(true, "virtio");
    await boot(false, "nbd");
    fs.unlinkSync(path.join(share, "output"));
    fs.unlinkSync(disk);
    await boot(true, "nbd");
    await boot(false, "virtio");
  } else {
    await boot(true, "nbd");
    await boot(false, "nbd");
    background();
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
