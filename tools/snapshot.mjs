// Experimental RAM-only snapshots. Only restore trusted, locally created state.
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fastPull } from "../lib/fast-pull.mjs";
import { dockerClient } from "../lib/docker-proxy.mjs";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { Relay, freePort } from "../lib/relay.mjs";
import { AutoForward } from "../lib/autoforward.mjs";
import { parsePorts, checkPorts } from "./snapshot-ports.mjs";
import { compatibility, readManifest } from "./snapshot-format.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  publish: { type: "string", short: "p", multiple: true, default: [] },
  pull: { type: "string" }, docker: { type: "boolean" }, exec: { type: "string" }, help: { type: "boolean" },
} });
const [action, dir] = positionals;
const restore = action === "restore";
if (values.help || positionals.length !== 2 || (!restore && action !== "save") || (restore && values.docker) || (values.pull && !values.docker)) {
  console.error(`node tools/snapshot.mjs save DIR [--docker [--pull IMAGE]] [--exec 'guest setup script']
node tools/snapshot.mjs restore DIR [-p HOST:VM ...] | restore DIR --exec 'guest command'
-p, --publish remaps a Docker-published VM port on localhost (e.g. -p 5432:25432).
Without --exec a restored Docker VM serves the API until Ctrl-C.
Use only trusted snapshots. The experimental format contains guest memory.`);
  process.exit(values.help ? 0 : 1);
}
const snapshot = path.resolve(dir);
const distDir = path.resolve(process.env.TD_DIST || "dist");
const started = performance.now();
const log = msg => console.error(`[${((performance.now() - started) / 1000).toFixed(3)}s] ${msg}`);
let relay, worker, forwards, pending, created = false, committed = false;

function wait(type, trigger) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), type === "agent-done" ? 600000 : 120000);
    pending = { type, resolve, reject, timeout };
    trigger?.();
  }).finally(() => {
    clearTimeout(pending.timeout);
    pending = null;
  });
}

async function job(script) {
  const id = randomUUID();
  const result = await wait("agent-done", () =>
    worker.postMessage({ type: "agent-job", job: id + "\n" + script + "\n" }));
  if (result.id !== id) throw new Error("Unexpected guest job ID");
  return result;
}

async function run(script) {
  const result = await job(script);
  if (result.rc !== 0) throw new Error(`Guest command failed (${result.rc}): ${result.output}`);
  return result.output;
}

async function pullImage(ip, fromImage) {
  const port = await freePort();
  const rule = await relay.forward(ip, 2375, port);
  const vm = {
    run: job,
    shareFile(path) {
      const id = randomUUID();
      worker.postMessage({ type: "file", id, path });
      return id;
    },
    unshareFile(id) { worker.postMessage({ type: "file", id, path: null }); },
  };
  try {
    let last;
    await fastPull({
      fromImage, vm, docker: dockerClient(port),
      cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers"),
      emit({ status }) {
        if (status !== last) log(status);
        last = status;
      },
    });
  } finally {
    await relay.unforward(rule);
  }
}

async function main() {
  const portMap = parsePorts(values.publish);
  if (portMap.size && (!restore || values.exec !== undefined)) {
    throw new Error("-p requires restore without --exec");
  }
  const version = compatibility(distDir);
  const manifest = restore ? readManifest(snapshot, version) : { ...version, docker: !!values.docker };
  if (portMap.size && !manifest.docker) throw new Error("-p requires a Docker snapshot");
  if (!restore) {
    fs.mkdirSync(snapshot, { mode: 0o700 });
    created = true;
  }
  const { docker, stateHash } = manifest;
  if (docker) {
    relay = new Relay();
    await relay.start();
  }
  worker = new Worker(new URL("./snapshot-worker.mjs", import.meta.url), { workerData: {
    distDir, cfg: "tinydock.cfg", mem: docker ? 1536 : 256,
    cmdline: docker ? "TD_AGENT=1" : "TD_AGENT=1 NODOCKER=1",
    netUrl: relay?.wsUrl, snapshot, restore, stateHash,
  } });
  worker.on("message", m => {
    if (m.type === "log") log(m.msg);
    if (m.type === pending?.type) pending.resolve(m);
  });
  worker.on("error", err => pending?.reject(err));
  worker.on("exit", code => pending?.reject(new Error(`VM exited (${code})`)));
  if (!restore) {
    const { info } = await wait("agent-hello");
    if (docker && (!info.docker || !info.ip)) throw new Error("Docker did not start");
    log("Guest ready");
    if (values.pull) await pullImage(info.ip, values.pull);
    if (values.exec) process.stdout.write(await run(values.exec));
    const begin = performance.now();
    const saved = await wait("saved", () => worker.postMessage({ type: "save" }));
    const data = { ...manifest, ip: info.ip, stateHash: saved.stateHash, bytes: saved.bytes };
    fs.writeFileSync(path.join(snapshot, "manifest.json"), JSON.stringify(data, null, 2), { flag: "wx" });
    committed = true;
    log(`Saved ${saved.bytes} bytes in ${Math.round(performance.now() - begin)} ms`);
    return;
  }
  await wait("restored");
  // Refresh wall time and prompt the new relay to learn the guest's MAC/IP.
  await run("hwclock -s -u" + (docker ? " && kill -USR1 $(pidof udhcpc)" : ""));
  if (docker) {
    const deadline = Date.now() + 5000;
    while (!(await relay.api("GET", "/api/sessions")).some(s => s.vmIP === manifest.ip)) {
      if (Date.now() > deadline) throw new Error("Relay did not learn guest IP");
      await sleep(50);
    }
    const port = await freePort();
    await relay.forward(manifest.ip, 2375, port);
    const res = await fetch(`http://127.0.0.1:${port}/_ping`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok || await res.text() !== "OK") throw new Error("Docker ping failed");
    log("Docker API ready");
    if (values.exec === undefined) {
      if (portMap.size) {
        const { json } = await dockerClient(port)("GET", "/containers/json");
        if (!Array.isArray(json)) throw new Error("Cannot list published Docker ports");
        await checkPorts(portMap, json);
        for (const [guest, host] of portMap) log(`Remapping localhost:${host} to VM port ${guest}`);
      }
      forwards = new AutoForward({ relay, vmIp: manifest.ip, upstreamPort: port, portMap, log });
      await forwards.start();
      console.log(`export DOCKER_HOST=tcp://127.0.0.1:${port}`);
      await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM"), once(worker, "exit")]);
      return;
    }
  }
  process.stdout.write(await run(values.exec ?? "uptime"));
}

try {
  await main();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await forwards?.stop().catch(() => {});
  await worker?.terminate();
  relay?.stop();
  if (created && !committed) fs.rmSync(snapshot, { recursive: true, force: true });
}
