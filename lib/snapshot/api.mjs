// The CLI owns process signals and output. Each library call owns its own VM.
import { once } from "node:events";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { distOptions, localDist } from "../dist.mjs";
import { fastPull } from "../fast-pull.mjs";
import { dockerClient } from "../docker-proxy.mjs";
import { Relay } from "../relay.mjs";
import { AutoForward } from "../autoforward.mjs";
import { parsePorts, checkPorts } from "./ports.mjs";
import { check, checkCompatibility, compatibility, readManifest, validHash } from "./format.mjs";
import { timings } from "./timing.mjs";
import { reconnect } from "./network.mjs";
import { captureWarm, parseWarmOption, warmTargets } from "./warm.mjs";
import { SnapshotVM } from "./runtime.mjs";
import { localPath, pinnedSource } from "./transfer.mjs";

function image(dist) {
  return localDist({ ...distOptions(), explicit: dist ?? process.env.TD_DIST });
}

async function instrument(operation, options, run) {
  const timing = timings(operation, options.onTiming);
  try {
    timing.begin("prepare");
    const result = await run(timing);
    timing.finish();
    return result;
  } catch (error) {
    throw timing.failure(error);
  }
}

export function save(dir, options = {}) {
  return instrument("save", options, timing => prepareSave(dir, options, timing));
}

async function prepareSave(dir, options, timing) {
  const { docker = false, title, pull, exec, dist, signal, log } = options;
  signal?.throwIfAborted();
  const setupTimeoutMs = options.setupTimeoutMs ?? 600000;
  check(options.setupTimeoutMs === undefined || (exec !== undefined &&
    Number.isInteger(options.setupTimeoutMs) && setupTimeoutMs > 0 && setupTimeoutMs <= 2147483647),
    "setupTimeoutMs requires exec and an integer from 1 to 2147483647");
  check(typeof docker === "boolean", "docker must be a boolean");
  check(exec === undefined || typeof exec === "string", "Expected a guest shell script");
  check(pull === undefined || (typeof pull === "string" && pull.length), "Expected an image name");
  check(!pull || docker, "pull requires docker: true");
  check(title === undefined || (typeof title === "string" && title.length <= 256), "Invalid snapshot title");
  check(!validHash(dir), "Cannot save directly into the cache");
  const destination = localPath(dir);
  check(!existsSync(destination), "Destination exists: " + destination);
  const distDir = image(dist);
  const warm = parseWarmOption(options.warm, docker);
  const manifest = { ...compatibility(distDir), docker, title };
  return start({ distDir, manifest, destination, exec, pull, warm, signal, log, setupTimeoutMs, timing });
}

export function restore(ref, options = {}) {
  return instrument("restore", options, timing => prepareRestore(ref, options, timing));
}

async function prepareRestore(ref, options, timing) {
  const { packDigest, publish = [], signal, dist, log, autoForward = true } = options;
  signal?.throwIfAborted();
  const { waitForReady } = options;
  check(waitForReady === undefined || typeof waitForReady === "function", "waitForReady must be a function");
  check(typeof autoForward === "boolean", "autoForward must be a boolean");
  check(Array.isArray(publish), "publish must be an array of HOST:VM strings");
  const portMap = parsePorts(publish);
  check(autoForward || !portMap.size, "publish requires automatic forwarding");
  const pinned = await pinnedSource(ref, signal, packDigest);
  const restoreDir = pinned?.dir ?? localPath(ref);
  const distDir = image(dist);
  const version = compatibility(distDir);
  if (pinned) checkCompatibility(pinned.manifest, { ...version, format: 3 });
  const manifest = pinned?.manifest ?? readManifest(restoreDir, version);
  check(!portMap.size || manifest.docker, "-p requires a Docker snapshot");
  return start({ distDir, manifest, restoreDir, portMap, autoForward,
    packDigest: pinned?.packDigest, signal, log, timing, waitForReady });
}

async function start({ distDir, manifest, destination, restoreDir, packDigest, portMap,
  autoForward, exec: setup, setupTimeoutMs, timing, waitForReady, pull, warm = [], signal: external, log: sink }) {
  check(sink === undefined || typeof sink === "function", "log must be a function");
  // A diagnostic callback must not crash the host or invalidate a completed save.
  function log(message) {
    try { Promise.resolve(sink?.(message)).catch(() => {}); } catch {}
  }
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const relay = manifest.docker ? new Relay() : undefined;
  let vm, forwards, dockerHost;
  const fail = err => controller.abort(err);
  const closed = once(signal, "abort").then(async () => {
    await forwards?.stop().catch(() => {});
    await Promise.all([vm?.terminate(), relay?.stop()]);
    return signal.reason;
  });
  async function close() {
    controller.abort(new Error("VM closed"));
    await closed;
  }

  async function wait(promise, ms = 120000) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(limit.reason);
      if (limit.aborted) abort();
      else limit.addEventListener("abort", abort, { once: true });
    });
    try { return await Promise.race([promise, cancelled]); }
    finally { limit.removeEventListener("abort", abort); }
  }

  function exec(script) { return command(script, 600000); }

  async function command(script, timeout, onProgress) {
    signal.throwIfAborted();
    check(typeof script === "string", "Expected a guest shell script");
    const { rc, output } = await wait(vm.run(script, { onProgress }), timeout).catch(error => {
      fail(error);
      throw error;
    });
    if (rc !== 0) {
      throw Object.assign(new Error(`Guest command failed (${rc}): ${output}`), { exitCode: rc, output });
    }
    return output;
  }

  async function pullImage(ip, fromImage) {
    const { id: rule, host_port: port } = await relay.forwardLocal(ip, 2375);
    try {
      let last;
      await fastPull({
        fromImage, vm, docker: dockerClient(port), signal,
        onImport() { if (!signal.aborted) timing.begin("image-import"); },
        cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers"),
        emit({ status }) {
          if (status !== last) log(status);
          last = status;
        },
      });
    } finally { await relay.unforward(rule); }
  }

  async function prepareWarm(ip) {
    const { id: rule, host_port: port } = await relay.forwardLocal(ip, 2375);
    try {
      return await captureWarm(warm, {
        docker: dockerClient(port),
        run: script => command(script, 600000),
        forward: async vmPort => {
          const { id, host_port } = await relay.forwardLocal(ip, vmPort);
          return { id, port: host_port };
        },
        unforward: id => relay.unforward(id),
        wait: promise => wait(promise, 600000),
        log,
      });
    } finally { await relay.unforward(rule); }
  }

  try {
    const overlap = !!(restoreDir && relay);
    if (relay) {
      timing.begin("relay");
      const starting = relay.start(signal).then(() => {
        relay.exited.then(() => { if (relay.failure) fail(relay.failure); });
        if (overlap && !signal.aborted) vm.worker.postMessage({ type: "relay-ready", url: relay.wsUrl });
      });
      if (overlap) starting.catch(fail);
      else await wait(starting);
    }
    signal.throwIfAborted();
    timing.begin(destination ? "boot" : "worker-start");
    signal.throwIfAborted();
    vm = new SnapshotVM({ distDir, manifest, packDigest, netUrl: overlap ? null : relay?.wsUrl, restoreDir,
      profileDecode: timing.enabled });
    vm.on("log", log);
    vm.on("snapshot-phase", (phase, decode) => { if (!signal.aborted) timing.begin(phase, decode); });
    vm.on("error", fail);
    vm.on("halt", () => fail(new Error("Guest halted")));
    vm.start();
    const info = await wait(vm.ready);
    if (destination) {
      if (relay && (!info.docker || !info.ip)) throw new Error("Docker did not start");
      log("Guest ready");
      if (pull) {
        timing.begin("image-download");
        await wait(pullImage(info.ip, pull), 600000);
      }
      let output = "";
      if (setup !== undefined) {
        timing.begin("setup");
        output = await command(setup, setupTimeoutMs, timing.progress);
      }
      let warmed;
      if (warm.length) {
        timing.begin("warm-connections");
        warmed = await wait(prepareWarm(info.ip), 900000);
      }
      timing.begin("capture");
      const begin = performance.now();
      const data = await vm.capture(destination, AbortSignal.any([signal, AbortSignal.timeout(120000)]),
        { warm: warmed });
      log(`Saved ${data.id} in ${Math.round(performance.now() - begin)} ms`);
      timing.begin("shutdown");
      await close();
      return { path: destination, id: data.id, output };
    }

    timing.begin("guest-clock");
    // Keep clock sync and network setup in a single guest round trip.
    // tdio clock sets millisecond time; hwclock only has whole seconds.
    const clock = "{ tdio clock 2>/dev/null || hwclock -s -u; }";
    await exec(relay ? clock + " || exit $?" + reconnect(manifest.ip) : clock);
    if (relay) {
      timing.begin("network");
      await wait(relay.waitForIP(manifest.ip, signal));
      timing.begin("docker-api");
      const { host_port: port } = await wait(relay.forwardLocal(manifest.ip, 2375));
      const res = await fetch(`http://127.0.0.1:${port}/_ping`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!res.ok || await res.text() !== "OK") throw new Error("Docker ping failed");
      dockerHost = `tcp://127.0.0.1:${port}`;
      log("Docker API ready");
      if (autoForward) {
        timing.begin("port-forwarding");
        forwards = new AutoForward({ relay, vmIp: manifest.ip, upstreamPort: port, portMap,
          targets: warmTargets(manifest.warm), log });
        let containers;
        if (portMap.size) {
          containers = await wait(forwards.get("/containers/json"));
          if (!Array.isArray(containers)) throw new Error("Cannot list published Docker ports");
          checkPorts(portMap, containers);
          for (const [guest, host] of portMap) log(`Remapping localhost:${host} to VM port ${guest}`);
        }
        signal.throwIfAborted();
        await wait(forwards.start(containers));
      }
    }
    signal.throwIfAborted();
    if (waitForReady) {
      timing.begin("application-ready");
      signal.throwIfAborted();
      await wait(Promise.resolve(waitForReady({ dockerHost, exec, signal })));
      signal.throwIfAborted();
    }
    return { dockerHost, exec, close, closed, [Symbol.asyncDispose]: close };
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    await close();
    throw reason;
  }
}
