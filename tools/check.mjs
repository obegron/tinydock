// All checks with real VMs that need nothing but this computer, before a release:
//   npm run check                    everything below, in 3 to 5 minutes. The first time, Kubernetes adds 3 to 10
//   npm run check -- smoke k3s       only these
//   npm run check -- --host-docker   also those that start a registry and S3 servers in this computer's own Docker
// Each has its own log. VMs run at the same time, as many as fit.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { distOptions, resolveBochs, resolveDist } from "../lib/dist.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "host-docker": { type: "boolean" } } });
process.chdir(path.join(import.meta.dirname, ".."));
const has = command => spawnSync(command, ["--help"], { stdio: "ignore" }).error === undefined;
const registry = `set -e; id=$(docker run --rm -d -p 127.0.0.1::5000 registry:2); trap 'docker stop "$id" >/dev/null' EXIT; address=$(docker port "$id" 5000/tcp); node tools/snapshot-integration.mjs "\${address##*:}"`;
// [command, GiB of memory, what it needs]
const all = {
  unit: ["node --test", 2],
  fuzz: ["node tools/fuzz.mjs --seconds 50", 3],
  smoke: ["node tools/smoke.mjs DIST", 2],
  snapshot: ["node tools/snapshot-probe.mjs && node tools/snapshot-probe.mjs --docker", 2],
  api: ["node tools/api-probe.mjs && node tools/api-probe.mjs --docker", 2],
  testcontainers: ["bash tools/testcontainers-probe.sh", 4],
  cluster: ["node tools/cluster-probe.mjs docker", 4, "docker"],
  k3s: ["node tools/cluster-probe.mjs k3s", 5, "kubectl"],
  ...(values["host-docker"] && { registry: [registry, 2, "docker"], garage: ["bash tools/garage-test.sh", 3, "docker"], rustfs: ["bash tools/rustfs-test.sh", 3, "docker"] }),
};
const unknown = positionals.find(name => !Object.hasOwn(all, name));
if (unknown) { console.error(`unknown check ${unknown}. There are: ${Object.keys(all).join(", ")}`); process.exit(2); }

const dist = await resolveDist({ ...distOptions(), say: console.log }), bochs = await resolveBochs({ say: console.log });
const logs = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-check-")), since = Date.now(), children = new Set();
const queue = (positionals.length ? positionals : Object.keys(all)).map(name => ({ name, command: all[name][0].replace("DIST", `"${dist}"`), size: all[name][1], needs: all[name][2] }));
// Half of what is free now, and not more at once than the processor can take: a slow VM is not a broken one.
let memory = Math.max(6, Math.floor(os.freemem() / 2 ** 30 / 2)), lanes = Math.max(1, Math.floor(os.availableParallelism() / 3));
const results = [], waiting = [];
const room = async size => { while (lanes < 1 || memory < Math.min(size, 6)) await new Promise(resolve => waiting.push(resolve)); lanes--; memory -= size; };
const leave = size => { lanes++; memory += size; for (const go of waiting.splice(0)) go(); };
process.on("SIGINT", () => { for (const child of children) try { process.kill(-child.pid, "SIGINT"); } catch {} });
console.log(`logs are in ${logs}`);
await Promise.all(queue.map(async ({ name, command, size, needs }) => {
  if (needs && !has(needs)) return results.push([name, `left out: there is no ${needs} command`]);
  await room(size);
  const begun = Date.now(), log = path.join(logs, name + ".log"), out = fs.openSync(log, "w");
  const child = spawn("bash", ["-c", command], { stdio: ["ignore", out, out], detached: true, env: { ...process.env, TINYDOCK_DIST: dist, TINYDOCK_BOCHS_DIR: bochs } });
  children.add(child);
  const [code] = await once(child, "exit");
  children.delete(child); fs.closeSync(out); leave(size);
  const ok = code === 0, time = `${Math.round((Date.now() - begun) / 1000)} s`;
  results.push([name, ok ? "ok" : "FAILED"]);
  console.log(`${ok ? "ok    " : "FAILED"} ${name.padEnd(15)} ${time}`);
  if (!ok) console.log(fs.readFileSync(log, "utf8").split("\n").slice(-25).map(line => "       " + line.slice(0, 300)).join("\n"));
}));
for (const [name, text] of results) if (/^left/.test(text)) console.log(`-      ${name.padEnd(15)} ${text}`);
const failed = results.filter(([, text]) => text === "FAILED").length;
console.log(failed ? `${failed} failed. Logs: ${logs}` : `all fine in ${Math.round((Date.now() - since) / 1000)} s`);
if (!failed) fs.rmSync(logs, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
