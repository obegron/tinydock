// Where does Docker API streaming time go? Moves the same random bytes
// between a RAM-only Docker guest and the host over each layer in turn:
//
//   guest      docker exec inside the guest (dockerd streaming, no network)
//   tcp        plain TCP over a relay port forward (the Docker API's path)
//   api        host docker CLI straight to the relay forward
//   proxy      host docker CLI through the launcher's Docker proxy
//
// in both directions: out = guest to host (exec stdout), in = host to guest
// (exec -i stdin).
//
//   node tools/api-throughput.mjs [dist] [--mib=N] [--rounds=N] [--only=a,b] [--relay-env=K=V,...]
//
// --relay-env overrides the tinydock relay profile, e.g. TCP_PACING_MODE=off.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { VM } from "../lib/vm.mjs";
import { Relay, freePort } from "../lib/relay.mjs";
import { startDockerProxy } from "../lib/docker-proxy.mjs";

const dist = process.argv.slice(2).find(a => !a.startsWith("--")) || "dist";
const mib = Number(process.argv.find(a => a.startsWith("--mib="))?.split("=")[1] || 32);
const rounds = Number(process.argv.find(a => a.startsWith("--rounds="))?.split("=")[1] || 3);
const bytes = mib << 20;
const only = process.argv.find(a => a.startsWith("--only="))?.slice(7).split(",");
const relayEnv = Object.fromEntries((process.argv.find(a => a.startsWith("--relay-env="))?.slice(12) || "")
  .split(",").filter(Boolean).map(kv => kv.split(/=(.*)/s).slice(0, 2)));
const blob = crypto.randomBytes(bytes);
const digest = crypto.createHash("sha256").update(blob).digest("hex");

const relay = new Relay({ env: relayEnv });
await relay.start(AbortSignal.timeout(3600000));
const vm = new VM({ distDir: path.resolve(dist), mem: 1536, netUrl: relay.wsUrl, cmdline: "TD_AGENT=1 TD_PORTRANGE=20000-29999" });
const info = await vm.start().ready;
assert.ok(info.docker && info.docker !== "none");
const run = async s => {
  const { rc, output } = await vm.run("set -eu\n" + s);
  assert.equal(rc, 0, output);
  return output.trim();
};
const { host_port: direct } = await relay.forwardLocal(info.ip, 2375);
const proxyPort = await freePort();
const proxy = await startDockerProxy({ listenPort: proxyPort, listenHost: "127.0.0.1", upstreamPort: direct, vm, fastPullEnabled: false });

// Ship the blob in over 9p so every path reads identical bytes.
const blobFile = path.join(os.tmpdir(), `td-api-${process.pid}.bin`);
fs.writeFileSync(blobFile, blob);
process.on("exit", () => fs.rmSync(blobFile, { force: true }));
const id = vm.shareFile(blobFile);
await run(`tdio cat file/${id} 8388608 >/tmp/blob && sha256sum /tmp/blob | cut -c1-64`).then(h => assert.equal(h, digest));
await run("docker pull -q alpine:3.23 >/dev/null && docker run -d --name sink -v /tmp:/io alpine:3.23 sleep 1d >/dev/null");

function cli(port, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { env: { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${port}` }, stdio: ["pipe", "pipe", "inherit"] });
    const hash = crypto.createHash("sha256");
    let got = 0;
    child.stdout.on("data", d => { got += d.length; hash.update(d); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve({ got, hex: hash.digest("hex") }) : reject(new Error(`docker ${args.join(" ")}: ${code}`)));
    child.stdin.end(input);
  });
}

// Plain TCP over a fresh relay forward to a one-shot guest nc.
async function tcp(dir) {
  const port = 9000 + Math.floor(Math.random() * 1000);
  const guest = dir === "out" ? `nc -l -p ${port} </tmp/blob` : `nc -l -p ${port} >/tmp/blob.in`;
  const listening = vm.run(guest);
  await new Promise(r => setTimeout(r, 1500));
  const rule = await relay.forwardLocal(info.ip, port);
  const t = performance.now();
  await new Promise((resolve, reject) => {
    const s = net.connect(rule.host_port, "127.0.0.1");
    const hash = crypto.createHash("sha256");
    let got = 0;
    s.on("error", reject);
    if (dir === "out") {
      s.on("data", d => {
        got += d.length; hash.update(d);
        if (got >= bytes) { s.destroy(); assert.equal(hash.digest("hex"), digest); resolve(); }
      });
    } else s.end(blob, resolve);
  });
  const seconds = (performance.now() - t) / 1000;
  const r = await listening;
  if (dir === "in") {
    assert.equal(r.rc, 0, r.output);
    assert.equal(await run("sha256sum /tmp/blob.in | cut -c1-64"), digest);
  }
  await relay.unforward(rule.id);
  return seconds;
}

async function timed(fn) {
  const t = performance.now();
  await fn();
  return (performance.now() - t) / 1000;
}

const paths = {
  "guest out": () => timed(() => run("docker exec sink cat /io/blob >/dev/null")),
  "guest in": () => timed(() => run("docker exec -i sink sh -c 'cat >/dev/null' </tmp/blob")),
  "tcp out": () => tcp("out"),
  "tcp in": () => tcp("in"),
  "api out": () => timed(async () => assert.equal((await cli(direct, ["exec", "sink", "cat", "/io/blob"])).hex, digest)),
  "api in": () => timed(() => cli(direct, ["exec", "-i", "sink", "sh", "-c", "cat >/dev/null"], blob)),
  "proxy out": () => timed(async () => assert.equal((await cli(proxyPort, ["exec", "sink", "cat", "/io/blob"])).hex, digest)),
  "proxy in": () => timed(() => cli(proxyPort, ["exec", "-i", "sink", "sh", "-c", "cat >/dev/null"], blob)),
  "api empty": () => timed(() => cli(direct, ["exec", "sink", "true"])),
  "proxy empty": () => timed(() => cli(proxyPort, ["exec", "sink", "true"])),
};
for (const name of Object.keys(paths)) if (only && !only.includes(name)) delete paths[name];
const results = Object.fromEntries(Object.keys(paths).map(k => [k, []]));
for (let r = 0; r < rounds; r++) {
  const order = Object.keys(paths);
  for (let i = 0; i < r; i++) order.push(order.shift()); // rotate the order each round
  for (const name of order) results[name].push(await paths[name]());
}
const median = v => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
console.log(`${mib} MiB random data, ${rounds} rounds, medians, relay ${JSON.stringify(relayEnv)}`);
for (const [name, v] of Object.entries(results)) {
  const s = median(v);
  const rate = name.endsWith("empty") ? "" : `  ${(mib / s).toFixed(1)} MiB/s`;
  console.log(`${name.padEnd(12)} ${s.toFixed(2)} s [${Math.min(...v).toFixed(2)}-${Math.max(...v).toFixed(2)}]${rate}`);
}
proxy.close?.();
await vm.terminate();
await relay.stop();
process.exit(0);
