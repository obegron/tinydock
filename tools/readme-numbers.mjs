// Re-measure the README's Numbers table against a real launcher.
//
//   node tools/readme-numbers.mjs [dist] [--quick] [--boots-only] [--disk-only]
//                                 [--disk-driver=nbd|virtio]
//
// --disk-only skips the launches without --disk. --disk-driver passes the
// driver to every --disk launch.
//
// Each VM runs with a fresh HOME, so the host layer cache starts cold. Guest
// commands go through the console, timed on the host between marker lines.
// Pulls use the public registry and depend on the network. Output is JSON.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { localBochs } from "../lib/dist.mjs";
import { freePort } from "../lib/relay.mjs";

const run = promisify(execFile);
const bootsOnly = process.argv.includes("--boots-only");
const quick = process.argv.includes("--quick");
const diskOnly = process.argv.includes("--disk-only");
const driver = process.argv.find(a => a.startsWith("--disk-driver="))?.split("=")[1];
const diskArgs = file => ["--disk", file, ...(driver ? ["--disk-driver", driver] : [])];
const dist = process.argv.slice(2).find(a => !a.startsWith("--")) || "dist";
const MiB = 1 << 20;
const results = {};
const record = (key, value) => {
  results[key] = [...(results[key] ?? []), value];
  console.error(`  ${key}: ${typeof value === "number" ? value.toFixed(2) : value}`);
};

class Tiny {
  constructor({ home, args = [] }) {
    this.home = home;
    this.args = args;
  }

  async start() {
    this.port = await freePort();
    const env = { ...process.env, HOME: this.home, USERPROFILE: this.home, TINYDOCK_BOCHS_DIR: localBochs() };
    const begin = performance.now();
    this.child = spawn(process.execPath, ["bin/tinydock.mjs", "--shell", "--dist", dist,
      "--port", String(this.port), ...this.args], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.exited = once(this.child, "exit");
    this.out = "";
    this.waiters = [];
    this.child.stdout.on("data", chunk => {
      this.out += chunk;
      for (const w of [...this.waiters]) w();
    });
    for await (const line of createInterface({ input: this.child.stderr })) {
      if (process.env.VERBOSE) console.error("    | " + line);
      if (line.includes("ready in ")) break;
    }
    this.ready = (performance.now() - begin) / 1000;
    this.docker = `tcp://127.0.0.1:${this.port}`;
    // Let the console shell settle before sending commands.
    await this.sh("true");
    return this.ready;
  }

  // Run a guest shell command; return [seconds, output]. The markers are
  // split with "" so the echoed input line never matches.
  async sh(cmd, timeoutMs = 600000) {
    const n = (this.n = (this.n ?? 0) + 1);
    const start = `__S${n}__`, end = `__E${n}__`;
    this.child.stdin.write(`echo __S""${n}__; ${cmd}; echo __E""${n}__ $?\n`);
    const until = text => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout: ${cmd}`)), timeoutMs);
      const check = () => {
        const i = this.out.indexOf(text);
        if (i < 0) return;
        clearTimeout(timer);
        this.waiters = this.waiters.filter(w => w !== check);
        resolve(i);
      };
      this.waiters.push(check);
      check();
    });
    const i = await until(start);
    const t = performance.now();
    const j = await until(end);
    const seconds = (performance.now() - t) / 1000;
    const tail = this.out.slice(j + end.length).match(/^ (\d+)/);
    const output = this.out.slice(i + start.length, j).replace(/\r/g, "").trim();
    assert.equal(tail?.[1], "0", `guest command failed: ${cmd}\n${output}`);
    return [seconds, output];
  }

  async dockerCli(...args) {
    const t = performance.now();
    const { stdout } = await run("docker", args, { env: { ...process.env, DOCKER_HOST: this.docker }, maxBuffer: 64 * MiB });
    return [(performance.now() - t) / 1000, stdout.trim()];
  }

  async stop() {
    this.child.stdin.write("exit\n");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 60000);
    await this.exited;
    clearTimeout(timer);
  }
}

const homes = [];
const newHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-numbers-"));
  homes.push(home);
  return home;
};

async function boot(key, args, home = newHome()) {
  const vm = new Tiny({ home, args });
  record(key, await vm.start());
  return vm;
}

// Host servers for the guest network test. HTTP GET sends zeros. BusyBox
// wget --post-file sends an empty body, so uploads use nc into a TCP sink
// that closes once every byte has arrived.
function sink(expected) {
  const server = net.createServer(socket => {
    let bytes = 0;
    socket.on("data", chunk => {
      bytes += chunk.length;
      if (bytes >= expected) socket.end();
    });
    socket.on("close", () => { server.received = bytes; });
  });
  server.listen(0, "0.0.0.0");
  return once(server, "listening").then(() => server);
}

async function hostServer() {
  const block = Buffer.alloc(MiB);
  const server = http.createServer((req, res) => {
    const size = Number(new URL(req.url, "http://x").searchParams.get("mib") || 16);
    res.writeHead(200, { "content-length": size * MiB });
    let left = size;
    const pump = () => {
      while (left > 0) {
        left--;
        if (!res.write(block)) return void res.once("drain", pump);
      }
      res.end();
    };
    pump();
  });
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  return server;
}

function hostAddress() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  throw new Error("No external IPv4 address for the guest network test");
}

try {
  const boots = quick ? 1 : 3;
  if (!diskOnly) {
    console.error("boot, --no-docker");
    for (let i = 0; i < boots; i++) await (await boot("boot_no_docker_s", ["--no-docker"])).stop();
    console.error("boot, Docker data in RAM");
    for (let i = 0; i < boots; i++) await (await boot("boot_docker_ram_s", [])).stop();
  }

  console.error("boot, --disk (new, then existing)");
  for (let i = 0; i < boots; i++) {
    const home = newHome();
    const disk = path.join(home, "data.img");
    await (await boot("boot_disk_new_s", diskArgs(disk), home)).stop();
    await (await boot("boot_disk_existing_s", diskArgs(disk), home)).stop();
    if (!bootsOnly && i === boots - 1) await workloads(home, disk);
  }
} finally {
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
}

async function workloads(home, disk) {
  const share = fs.mkdtempSync(path.join(home, "share-"));
  console.error("Docker work on --disk, cold host layer cache");
  const vm = await boot("boot_disk_share_s", [...diskArgs(disk), "--share", share], home);
  record("pull_alpine_s", (await vm.dockerCli("pull", "alpine:3.23"))[0]);
  record("pull_nginx_cold_s", (await vm.dockerCli("pull", "nginx:alpine"))[0]);
  await vm.dockerCli("rmi", "nginx:alpine");
  record("pull_nginx_warm_s", (await vm.dockerCli("pull", "nginx:alpine"))[0]);
  record("repull_present_s", (await vm.dockerCli("pull", "nginx:alpine"))[0]);
  const web = await freePort();
  const begin = performance.now();
  record("run_d_nginx_s", (await vm.dockerCli("run", "-d", "-p", `${web}:80`, "nginx:alpine"))[0]);
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${web}/`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);
    if (ok) break;
    await new Promise(r => setTimeout(r, 200));
  }
  record("run_to_http_s", (performance.now() - begin) / 1000);

  console.error("guest I/O and CPU");
  const size = 64;
  const drop = "sync; echo 3 >/proc/sys/vm/drop_caches";
  record("disk_write_MBps", size / (await vm.sh(`dd if=/dev/zero of=/mnt/data/t bs=1M count=${size} conv=fsync 2>/dev/null`))[0]);
  await vm.sh(drop);
  record("disk_read_MBps", size / (await vm.sh("dd if=/mnt/data/t of=/dev/null bs=1M 2>/dev/null"))[0]);
  await vm.sh("rm /mnt/data/t");
  const shareSize = 16;
  record("share_write_MBps", shareSize / (await vm.sh(`dd if=/dev/zero of=/mnt/host/t bs=1M count=${shareSize} conv=fsync 2>/dev/null`))[0]);
  assert.equal(fs.statSync(path.join(share, "t")).size, shareSize * MiB);
  await vm.sh(drop);
  record("share_read_MBps", shareSize / (await vm.sh("dd if=/mnt/host/t of=/dev/null bs=1M 2>/dev/null"))[0]);
  await vm.sh("rm /mnt/host/t");
  // Real binaries rather than zeros or random data, so gzip does real work.
  const cpuSize = 8;
  await vm.sh(`tar cf - /usr /lib 2>/dev/null | head -c ${cpuSize * MiB} >/tmp/cpu.bin`);
  record("sha256_MBps", cpuSize / (await vm.sh("sha256sum /tmp/cpu.bin >/dev/null"))[0]);
  record("gzip_MBps", cpuSize / (await vm.sh("gzip -c /tmp/cpu.bin >/dev/null"))[0]);
  await vm.sh("rm /tmp/cpu.bin");

  console.error("guest network through the relay");
  const server = await hostServer();
  const url = `http://${hostAddress()}:${server.address().port}`;
  const down = 16, up = 8;
  record("net_down_MiBps", down / (await vm.sh(`wget -q -O /dev/null '${url}/?mib=${down}'`))[0]);
  await vm.sh(`head -c ${up * MiB} /dev/zero >/tmp/up.bin`);
  const upload = await sink(up * MiB);
  record("net_up_MiBps", up / (await vm.sh(`nc ${hostAddress()} ${upload.address().port} </tmp/up.bin >/dev/null`))[0]);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(upload.received, up * MiB, "upload did not reach the host");
  upload.close();
  await vm.sh("rm /tmp/up.bin");
  server.close();
  await vm.stop();

  if (diskOnly) return;
  console.error("in-VM pull (--no-fast-pull)");
  const slow = await boot("boot_no_fast_pull_s", ["--no-fast-pull"]);
  record("pull_nginx_in_vm_s", (await slow.dockerCli("pull", "nginx:alpine"))[0]);
  await slow.stop();
}

const median = values => {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const summary = Object.fromEntries(Object.entries(results).map(([key, values]) =>
  [key, { median: +median(values).toFixed(2), min: +Math.min(...values).toFixed(2), max: +Math.max(...values).toFixed(2), n: values.length }]));
console.log(JSON.stringify({ date: new Date().toISOString(), node: process.version, driver: driver ?? "default", host: `${os.cpus()[0].model}, ${os.cpus().length} threads`, summary }, null, 2));
process.exit(0);
