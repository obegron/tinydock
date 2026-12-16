// Experimental RAM-only snapshots. Only restore trusted, locally created state.
import { distOptions, localDist } from "../dist.mjs";
import { SnapshotVM } from "./runtime.mjs";
import { localPath, packedTransfer, storageCommand } from "./transfer.mjs";
import { cacheCommand, cachedSnapshot } from "./cache.mjs";
import { once } from "node:events";
import { fastPull } from "../fast-pull.mjs";
import { dockerClient } from "../docker-proxy.mjs";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { Relay, freePort } from "../relay.mjs";
import { AutoForward } from "../autoforward.mjs";
import { parsePorts, checkPorts } from "./ports.mjs";
import { checkCompatibility, compatibility, readManifest, validHash } from "./format.mjs";

const options = {
  dist: { type: "string" },
  "pack-dir": { type: "string" }, reupload: { type: "boolean" },
  "pack-digest": { type: "string" }, base: { type: "string" }, "base-digest": { type: "string" },
  title: { type: "string" },
  publish: { type: "string", short: "p", multiple: true, default: [] },
  pull: { type: "string" }, docker: { type: "boolean" }, exec: { type: "string" }, help: { type: "boolean", short: "h" },
};

function usageError(message) {
  console.error(`tinydock snapshot: ${message}\nRun tinydock snapshot --help for usage.`);
  process.exit(1);
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options });
} catch (error) {
  usageError(error.message);
}
const { values, positionals } = args;
const [action, dir] = positionals;
const restore = action === "restore";
const runtime = restore || action === "save";
const packDigest = values["pack-digest"];
const packDir = values["pack-dir"];
const baseDigest = values["base-digest"];
const count = { pack: 3, cache: { ls: 2, du: 2, rm: 3 }[dir], inspect: 2, verify: 2, copy: 3, push: 3, pull: 2, migrate: 3, save: 2, restore: 2 };
const invalid = !runtime && (values.docker || values.exec !== undefined || values.publish.length);
const packedPull = action === "pull" && !!packDir;
const packedPush = action === "push" && !!packDigest;
const badPack = (values.reupload && !packedPush) || (packDir !== undefined && !packedPull) || (packDigest !== undefined &&
  (!["restore", "verify", "push"].includes(action) || !validHash(packDigest) || validHash(dir)));
const badBase = (values.base !== undefined || baseDigest !== undefined) &&
  ((action !== "pack" && !packedPull) || !values.base || validHash(values.base) || !validHash(baseDigest));
if (values.help || !action) {
  console.log(`tinydock snapshot save DIR [--title NAME] [--docker [--pull IMAGE]] [--exec 'guest setup script']
tinydock snapshot restore DIR|DIGEST [-p HOST:VM ... | --exec 'guest command']
tinydock snapshot pack DIR|DIGEST NEW_DIR [--base PACK_DIR --base-digest sha256:DIGEST]
tinydock snapshot restore PACK_DIR --pack-digest sha256:DIGEST [-p HOST:VM ... | --exec COMMAND]
tinydock snapshot verify PACK_DIR --pack-digest sha256:DIGEST
tinydock snapshot push PACK_DIR s3://BUCKET/PREFIX --pack-digest sha256:DIGEST [--reupload]
tinydock snapshot pull s3://BUCKET/PREFIX@sha256:DIGEST --pack-dir NEW_DIR [--base PACK_DIR --base-digest sha256:DIGEST]
tinydock snapshot cache ls|du
tinydock snapshot cache rm sha256:DIGEST
tinydock snapshot inspect REF
tinydock snapshot verify REF (format 3, remote references require a digest)
tinydock snapshot migrate TRUSTED_FORMAT_2_DIR NEW_DIR
tinydock snapshot copy SOURCE DEST (native directories or oci-layout:///absolute/path)
tinydock snapshot push SOURCE oci://HOST/REPO:TAG|s3://BUCKET/PREFIX
tinydock snapshot pull oci://HOST/REPO@sha256:DIGEST|s3://BUCKET/PREFIX@sha256:DIGEST
-p, --publish remaps a Docker-published VM port on localhost (e.g. -p 5432:25432).
Without --exec a restored Docker VM serves the API until Ctrl-C.
Image lookup is offline. Use --dist DIR or TD_DIST to override the local build or cached release.
Use only trusted snapshots. The experimental format contains guest memory.`);
  process.exit(values.help ? 0 : 1);
}

if (!Object.hasOwn(count, action)) usageError("Unknown command " + action);
if (action === "cache" && !Number.isInteger(count.cache)) usageError("Expected cache ls, du or rm");
if (positionals.length !== count[action]) usageError("Wrong number of arguments for " + action);
if (badBase) usageError("Provide --base DIR and --base-digest sha256:DIGEST together for pack or packed pull");
if (badPack) usageError("Check --pack-digest, --pack-dir and --reupload for " + action);
if (invalid || (restore && values.docker)) usageError("Use --docker with save, --exec with save or restore and -p with restore");
if (values.pull !== undefined && !values.docker) usageError("--pull requires save --docker");
if (values.title !== undefined && action !== "save") usageError("--title requires save");

const distDir = localDist({ ...distOptions(), explicit: values.dist ?? process.env.TD_DIST });
const started = performance.now();
const log = msg => console.error(`[${((performance.now() - started) / 1000).toFixed(3)}s] ${msg}`);
let relay, vm, forwards;
const controller = new AbortController();
const { signal } = controller;
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());

function wait(promise, ms = 120000) {
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    const abort = () => reject(timeout.reason);
    if (timeout.aborted) abort();
    else timeout.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => timeout.removeEventListener("abort", abort));
  });
}

async function run(script) {
  const result = await wait(vm.run(script), 600000);
  if (result.rc !== 0) throw new Error(`Guest command failed (${result.rc}): ${result.output}`);
  return result.output;
}

async function pullImage(ip, fromImage) {
  const port = await freePort();
  const rule = await relay.forward(ip, 2375, port);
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
  const base = values.base ? { dir: localPath(values.base), pin: baseDigest } : undefined;
  if (packedPush || packedPull) {
    const result = await packedTransfer(positionals, { packDigest, packDir, base, reupload: values.reupload }, distDir, signal);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === "pack") {
    const { pack } = await import("./packs.mjs");
    const cached = validHash(dir) ? await cachedSnapshot(dir, signal) : undefined;
    const dest = positionals[2];
    if (!dest || validHash(dest)) throw new Error("Expected a new local pack directory");
    if (base) console.error("Shared packs can retain secrets from the base snapshot.");
    const result = await pack(localPath(dir), localPath(dest), base, signal, cached?.index);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  let packed;
  if (packDigest) {
    const { openPacks, verifyPacks } = await import("./pack-reader.mjs");
    packed = openPacks(localPath(dir), packDigest);
    if (action === "verify") {
      await verifyPacks(packed, signal);
      console.log(JSON.stringify({ revision: packDigest, id: packed.manifest.id,
        rawBytes: packed.lengths[0] + packed.lengths[1] }, null, 2));
      return;
    }
  }
  if (!runtime) {
    const result = action === "cache"
      ? await cacheCommand(dir, positionals[2], signal)
      : await storageCommand(positionals, distDir, signal);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const snapshot = localPath(dir);
  if (validHash(dir) && !restore) throw new Error("Cannot save directly into the cache");
  const pinned = packed ?? (validHash(dir) ? await cachedSnapshot(dir, signal) : undefined);
  const portMap = parsePorts(values.publish);
  if (portMap.size && (!restore || values.exec !== undefined)) {
    throw new Error("-p requires restore without --exec");
  }
  const version = compatibility(distDir);
  if (pinned) checkCompatibility(pinned.manifest, { ...version, format: 3 });
  const manifest = pinned?.manifest ?? (restore ? readManifest(snapshot, version)
    : { ...version, docker: !!values.docker, title: values.title });
  if (portMap.size && !manifest.docker) throw new Error("-p requires a Docker snapshot");
  if (!restore && existsSync(snapshot)) throw new Error("Destination exists: " + snapshot);
  const { docker } = manifest;
  if (docker) {
    relay = new Relay();
    await wait(relay.start());
  }
  vm = new SnapshotVM({ distDir, manifest, packDigest, netUrl: relay?.wsUrl, restoreDir: restore ? snapshot : undefined });
  vm.on("log", log);
  vm.on("error", err => controller.abort(err));
  vm.on("halt", () => controller.abort(new Error("Guest halted")));
  vm.start();
  const info = await wait(vm.ready);
  if (!restore) {
    if (docker && (!info.docker || !info.ip)) throw new Error("Docker did not start");
    log("Guest ready");
    if (values.pull) await wait(pullImage(info.ip, values.pull), 600000);
    if (values.exec) process.stdout.write(await run(values.exec));
    const begin = performance.now();
    const data = await vm.capture(snapshot, AbortSignal.any([signal, AbortSignal.timeout(120000)]));
    log(`Saved ${data.id} in ${Math.round(performance.now() - begin)} ms`);
    return;
  }
  // Refresh wall time and prompt the new relay to learn the guest's MAC/IP.
  await run("hwclock -s -u" + (docker ? " && kill -USR1 $(pidof udhcpc)" : ""));
  if (docker) {
    const deadline = Date.now() + 5000;
    while (!(await relay.api("GET", "/api/sessions")).some(s => s.vmIP === manifest.ip)) {
      if (Date.now() > deadline) throw new Error("Relay did not learn guest IP");
      await sleep(50);
    }
    const port = await freePort();
    await wait(relay.forward(manifest.ip, 2375, port));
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
      await wait(forwards.start());
      console.log(`export DOCKER_HOST=tcp://127.0.0.1:${port}`);
      if (!signal.aborted) await once(signal, "abort");
      if (signal.reason.name !== "AbortError") throw signal.reason;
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
  await vm?.terminate();
  relay?.stop();
}
