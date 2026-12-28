// The CLI owns process signals and output. Each library call owns its own VM.
import { clockAction, setClock } from "../clock.mjs";
import { mountShared, shareAction } from "../shared-folder.mjs";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import http from "node:http";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { chooseDiskDriver, lockDisk, prepareDisk } from "../disk.mjs";
import { distOptions, HEAP_GUEST_MEM, localBochs, localDist, resolveBochs, resolveDist } from "../dist.mjs";
import { fastPull } from "../fast-pull.mjs";
import { dockerClient, startDockerProxy } from "../docker-proxy.mjs";
import { checkName, register } from "../registry.mjs";
import { offerCompose } from "../compose.mjs";
import { openSession } from "../exec.mjs";
import { Relay, networkRules, trustInContainer } from "../relay.mjs";
import { AutoForward, busyPorts, hostPortProblem, portChooser } from "../autoforward.mjs";
import { parsePorts, checkPorts, probeDocker } from "./ports.mjs";
import { openSavedDisk, saveDisk } from "./disk.mjs";
import { check, checkCompatibility, compatibility, identity, imageDigest, runtimeCompatibility, readManifest, snapshotIn, validHash } from "./format.mjs";
import { hostCommand } from "./tests.mjs";
import { timings } from "./timing.mjs";
import { hostPaths } from "../host-paths.mjs";
import { dashboard } from "../web/open.mjs";
import { checkpoints } from "../checkpoints.mjs";
import { closeRelayConnections, defaultNetwork, reconnect, resolvConf } from "./network.mjs";
import { chooseNameserver, chooseSearch } from "../host-dns.mjs";
import { SnapshotVM } from "./runtime.mjs";
import { madeWith, remember } from "./list.mjs";
import { knownOptions } from "../options.mjs";
import { keepMemory } from "./kept.mjs";
import { localPath, pinnedSource } from "./transfer.mjs";

function duration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`;
}

export function image(dist) {
  return localDist({ ...distOptions(), explicit: dist ?? process.env.TINYDOCK_DIST });
}

// What tinydock itself downloads at its first start, for programs that only use this.
export async function download(dist, log = message => console.error("[tinydock] " + message)) {
  if (!(dist ?? process.env.TINYDOCK_DIST)) await resolveDist({ ...distOptions(), say: log });
  if (!process.env.TINYDOCK_BOCHS_DIR) await resolveBochs({ say: log });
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

function checkNetwork(network, docker) {
  if (network === undefined) return;
  check(docker, "network requires a Docker snapshot");
  try { networkRules(network); } catch (error) { check(false, "network: " + error.message); }
}
function checkJit(jit) { check(jit === undefined || typeof jit === "boolean", "jit must be a boolean"); }

export const SAVE_OPTIONS = ["docker", "title", "pull", "exec", "prepare", "dist", "signal", "log", "mem", "disk", "diskSize", "network", "jit", "setupTimeoutMs", "onSetupOutput", "onTiming", "warm"];
export function save(dir, options = {}) {
  knownOptions("save", options, SAVE_OPTIONS);
  return instrument("save", options, timing => prepareSave(dir, options, timing));
}

const layerCache = path.join(os.homedir(), ".cache", "tinydock", "layers");

async function prepareSave(dir, options, timing) {
  const { docker = true, title, pull, exec, dist, signal, log, mem } = options;
  signal?.throwIfAborted();
  check(options.onSetupOutput === undefined || typeof options.onSetupOutput === "function", "onSetupOutput must be a function");
  const prepare = Array.isArray(options.prepare) ? hostCommand(options.prepare) : options.prepare;
  check(prepare === undefined || typeof prepare === "function", "prepare must be a function, or a command as an array");
  check(!prepare || docker, "prepare requires a VM with Docker");
  const setupTimeoutMs = options.setupTimeoutMs ?? 600000;
  check(options.setupTimeoutMs === undefined || ((exec !== undefined || prepare) &&
    Number.isInteger(options.setupTimeoutMs) && setupTimeoutMs > 0 && setupTimeoutMs <= 2147483647),
    "setupTimeoutMs requires exec or prepare and an integer from 1 to 2147483647");
  check(typeof docker === "boolean", "docker must be a boolean");
  check(mem === undefined || (Number.isInteger(mem) && mem >= 64 && mem <= HEAP_GUEST_MEM),
    `mem must be a whole number of MiB from 64 to ${HEAP_GUEST_MEM} for a snapshot`);
  check(exec === undefined || typeof exec === "string", "Expected a guest shell script");
  check(pull === undefined || (typeof pull === "string" && pull.length), "Expected an image name");
  check(!pull || docker, "pull requires a VM with Docker");
  checkJit(options.jit);
  checkNetwork(options.network, docker);
  check(options.warm === undefined, "Experimental warm connections are unsupported. Save a direct snapshot instead.");
  check(title === undefined || (typeof title === "string" && title.length <= 256), "Invalid snapshot title");
  check(!validHash(dir), "Cannot save directly into the cache");
  const destination = localPath(dir);
  check(!existsSync(destination), "Destination exists: " + destination);
  await download(dist, log);
  const distDir = image(dist);
  check(options.disk === undefined || (typeof options.disk === "string" && options.disk), "disk must be a file name");
  check(options.disk === undefined || docker, "disk requires a VM with Docker");
  check(options.diskSize === undefined || options.disk !== undefined, "diskSize requires disk");
  const manifest = { ...compatibility(distDir), docker, title, mem, made: madeWith(distDir) };
  let disk;
  if (options.disk !== undefined) {
    // Fail before creating the file if this build cannot save a disk.
    chooseDiskDriver("virtio", distDir, localBochs());
    disk = prepareDisk(options.disk, options.diskSize ?? "20G");
    try { disk.lock = await lockDisk(disk); }
    catch (error) { closeSync(disk.fd); throw error; }
  }
  return start({ disk, distDir, manifest, destination, exec, prepare, pull, signal, log, setupTimeoutMs, prepareTimeoutMs: options.setupTimeoutMs, timing, jit: options.jit, network: options.network, onSetupOutput: options.onSetupOutput });
}

export function restore(ref, options = {}) {
  knownOptions("restore", options, ["packDigest", "map", "port", "name", "signal", "dist", "log", "autoForward", "bind", "shareJit", "keepMemory", "waitForReady", "jit", "network", "onTiming"]);
  return instrument("restore", options, timing => prepareRestore(ref, options, timing));
}

// The guest RAM of a Docker snapshot in MiB, or an error if it cannot be restored here.
export async function snapshotMem(ref, { packDigest, signal, dist }) {
  const pinned = await pinnedSource(ref, signal, packDigest);
  const manifest = pinned?.manifest ?? readManifest(snapshotIn(localPath(ref)), runtimeCompatibility(image(dist)));
  check(manifest.docker, "this needs a snapshot with Docker");
  return manifest.mem ?? 1536;
}

async function prepareRestore(ref, options, timing) {
  const { packDigest, map = [], port: apiAt, name, signal, dist, log, autoForward = true, bind = "127.0.0.1", shareJit = true, keepMemory: keeps = false } = options;
  signal?.throwIfAborted();
  const { waitForReady } = options;
  check(waitForReady === undefined || typeof waitForReady === "function", "waitForReady must be a function");
  check(typeof autoForward === "boolean", "autoForward must be a boolean");
  checkJit(options.jit);
  check(typeof shareJit === "boolean", "shareJit must be a boolean");
  check(typeof keeps === "boolean", "keepMemory must be a boolean");
  check(Array.isArray(map), "map must be an array of HOST:VM strings");
  check(apiAt === undefined || (Number.isInteger(apiAt) && apiAt >= 0 && apiAt < 65536), "port must be a number from 0 to 65535");
  if (name !== undefined) checkName(name);
  check(typeof bind === "string" && isIPv4(bind), "bind must be an IPv4 address of this computer");
  const portMap = parsePorts(map);
  check(autoForward || !portMap.size, "map requires automatic forwarding");
  const pinned = await pinnedSource(ref, signal, packDigest);
  const restoreDir = pinned?.dir ?? snapshotIn(localPath(ref));
  await download(dist, log);
  const distDir = image(dist);
  // Verify executable glue and WASM before creating the worker. Decode
  // checks guest files before deserialization or guest execution.
  const version = runtimeCompatibility(distDir);
  if (pinned) checkCompatibility(pinned.manifest, version);
  const manifest = pinned?.manifest ?? readManifest(restoreDir, version);
  if (pinned?.packDigest) checkCompatibility(manifest, { image: imageDigest(distDir) });
  check(!portMap.size || manifest.docker, "map requires a snapshot with Docker");
  checkNetwork(options.network, manifest.docker);
  if (apiAt) {
    const problem = await hostPortProblem(apiAt, "tcp", bind);
    if (problem) throw Object.assign(new Error(`cannot listen on ${bind}:${apiAt}: ${problem === "EADDRINUSE" ? "the port is in use, perhaps by another tinydock or Docker" : problem}`), { code: "ERR_TINYDOCK_PORT" });
  }
  const disk = manifest.disk && openSavedDisk(restoreDir, manifest.disk);
  return start({ apiAt, name, disk, distDir, manifest, restoreDir, portMap, autoForward, bind,
    packDigest: pinned?.packDigest, signal, log, timing, waitForReady, jit: options.jit, network: options.network, shareJit, keeps });
}

// Closes the disk when the VM has stopped, however it stops.
async function start({ disk, ...options }) {
  let running;
  const release = () => { if (disk) { closeSync(disk.fd); disk.lock?.close(); } };
  try {
    const { lock, ...file } = disk ?? {};
    running = await startVM({ ...options, disk: disk && file });
  } catch (error) {
    release();
    throw error;
  }
  if (running.closed) running.closed.then(release);
  else release();
  return running;
}

async function startVM({ apiAt, name, disk, network, jit, shareJit, keeps, distDir, manifest, destination, restoreDir, packDigest, portMap,
  autoForward, bind, exec: setup, prepare, onSetupOutput, setupTimeoutMs, prepareTimeoutMs, timing, waitForReady, pull, signal: external, log: sink }) {
  check(sink === undefined || typeof sink === "function", "log must be a function");
  // A diagnostic callback must not crash the host or invalidate a completed save.
  function log(message) {
    try { Promise.resolve(sink?.(message)).catch(() => {}); } catch {}
  }
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  // Boots and restores use this host's DNS, like the launcher. The relay
  // hands it out on DHCP renewals, and restores install it right away.
  let dns;
  if (manifest.docker) {
    const nameserver = chooseNameserver();
    if (nameserver.source === "fallback") log(`No usable host DNS server; the VM uses ${nameserver.ip}`);
    dns = { ip: nameserver.ip, conf: resolvConf(nameserver.ip, chooseSearch().list) };
  }
  const begun = Date.now();
  const relay = manifest.docker ? new Relay({ env: { ...networkRules(network), DNS_SERVER_IP: dns.ip }, network }) : undefined;
  let page, vm, keep, relayReady, forwards, dockerHost, apiPort, api;
  const fail = err => controller.abort(err);
  const closed = once(signal, "abort").then(async () => {
    await forwards?.stop().catch(() => {});
    page?.close();
    api?.closeAllConnections();
    api?.close();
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

  function exec(script) { return command(typeof script === "string" ? `${offerCompose}\n${script}` : script, 600000); }

  async function command(script, timeout, onProgress, onOutput) {
    signal.throwIfAborted();
    check(typeof script === "string", "Expected a guest shell script");
    const { rc, output } = await wait(vm.run(script, { onProgress, onOutput }), timeout).catch(error => {
      if (error.code !== "ERR_VM_RESET") fail(error); // the VM runs on after a reset
      throw error;
    });
    if (rc !== 0) {
      throw Object.assign(new Error(`Guest command failed (${rc}): ${output}`), { exitCode: rc, output });
    }
    return output;
  }

  // A setup can take many minutes. Show its output as it comes, say that it
  // is still running when it is quiet, and keep the end of it for a timeout.
  async function runSetup() {
    const begin = Date.now(), limit = duration(setupTimeoutMs);
    let tail = "", quiet = begin;
    log(`Running setup (limit ${limit})`);
    const timer = setInterval(() => {
      if (Date.now() - quiet < 30000) return;
      quiet = Date.now();
      const last = tail.trimEnd().split("\n").at(-1);
      log(`Setup still running after ${duration(Date.now() - begin)} (limit ${limit})${!onSetupOutput && last ? `. Its last line: ${last.slice(-200)}` : ""}`);
    }, 5000);
    try {
      // Without set -e, a script goes on after its first error, and often waits for what never comes.
      const output = await command(`${offerCompose}\nset -e\n${setup}`, setupTimeoutMs, timing.progress, text => {
        if (onSetupOutput) quiet = Date.now();
        tail = (tail + text).slice(-2000);
        try { onSetupOutput?.(text); } catch {}
      });
      log(`Setup finished in ${duration(Date.now() - begin)}`);
      return output;
    } catch (error) {
      if (error?.name === "TimeoutError") Object.assign(error, { output: tail });
      throw error;
    } finally { clearInterval(timer); }
  }

  // Host-side setup uses the VM's Docker and published ports, like a restore.
  async function runPrepare(ip) {
    const { id: rule, host_port: port } = await wait(relay.forwardLocal(ip, 2375));
    const forwarding = new AutoForward({ relay, vmIp: ip, upstreamPort: port, portMap: new Map(), log });
    let proxy;
    try {
      await wait(forwarding.start());
      // Images that the command needs are unpacked on this computer, not in the VM.
      proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: port, vm,
        fastPullEnabled: true, cacheDir: layerCache, mapMounts: hostPaths(() => vm.shareDir, { snapshot: true }), checkPorts: id => forwarding.portProblem(id), choosePorts: portChooser({ bind: "127.0.0.1" }) });
      const begin = Date.now();
      log("Running the host command" + (prepareTimeoutMs ? ` (limit ${duration(prepareTimeoutMs)})` : ""));
      const limit = prepareTimeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(prepareTimeoutMs)]) : signal;
      await prepare({ dockerHost: `tcp://127.0.0.1:${proxy.address().port}`, exec, signal: limit });
      limit.throwIfAborted();
      log(`Host command finished in ${duration(Date.now() - begin)}`);
    } catch (error) {
      const free = signal.aborted ? NaN : parseInt(await exec("df -Pm /var/lib/docker | awk 'NR==2 {print $4}'").catch(() => ""), 10);
      if (free < 100) log("The VM has almost no space left for Docker. " + (disk ? "Use a larger disk image" : "Keep Docker's data on a disk image with --disk FILE, or raise --mem"));
      throw error;
    } finally {
      if (proxy) {
        proxy.closeAllConnections();
        proxy.close();
      }
      await forwarding.stop().catch(() => {});
      await relay.unforward(rule).catch(() => {});
    }
  }

  // A free port on this computer for one container port, so tests in several
  // VMs from one snapshot do not need to agree on ports.
  const endpoints = new Map();
  function endpoint(container, port) {
    const key = `${container}:${port}`;
    if (!endpoints.has(key)) {
      const opening = openEndpoint(container, port);
      endpoints.set(key, opening);
      opening.catch(() => endpoints.delete(key));
    }
    return endpoints.get(key);
  }

  async function openEndpoint(container, port) {
    signal.throwIfAborted();
    check(relay, "endpoint requires a Docker snapshot");
    check(typeof container === "string" && container, "endpoint requires a container name");
    check(Number.isInteger(port) && port > 0 && port < 65536, "endpoint requires the port inside the container");
    const response = await wait(fetch(`http://127.0.0.1:${apiPort}/containers/${encodeURIComponent(container)}/json`, { signal }));
    if (response.status === 404) throw new Error(`No container named ${container} in this VM`);
    if (!response.ok) throw new Error(`Docker cannot inspect ${container} (HTTP ${response.status})`);
    const { State, HostConfig, NetworkSettings } = await wait(response.json());
    if (!State.Running) throw new Error(`Container ${container} is not running`);
    // With host networking the container's port is the VM's port.
    const published = HostConfig?.NetworkMode === "host" ? port
      : Number(NetworkSettings?.Ports?.[`${port}/tcp`]?.[0]?.HostPort);
    if (!published) throw new Error(`Container ${container} does not publish port ${port}. Start it with -p ${port}`);
    const { host_port } = await wait(relay.forwardLocal(manifest.ip, published, bind));
    return { host: bind, port: host_port };
  }

  async function syncGuest() {
    // Keep RNG reseed, clock sync and network setup in a single guest round
    // trip. Restored VMs share the snapshot's RNG state until the reseed.
    // tdio clock sets millisecond time; hwclock only has whole seconds.
    const clock = "tdio reseed || exit $?; { tdio clock 2>/dev/null || hwclock -s -u; }";
    const resumed = (!relay || defaultNetwork(manifest.ip)) && await wait(vm.resumeGuest(!!relay, dns?.conf));
    if (!resumed) await exec(relay ? clock + " || exit $?" + reconnect(manifest.ip, process.env, dns.conf) : clock);
  }

  async function pullImage(ip, fromImage) {
    const { id: rule, host_port: port } = await relay.forwardLocal(ip, 2375);
    const agent = new http.Agent({ keepAlive: true });
    try {
      let last;
      await fastPull({
        fromImage, vm, docker: dockerClient(port, agent), signal,
        onImport() { if (!signal.aborted) timing.begin("image-import"); },
        cacheDir: layerCache,
        emit({ status }) {
          if (status !== last) log(status);
          last = status;
        },
      }).catch(error => {
        if (!/no space left on device/.test(error.message)) throw error;
        throw new Error(`${fromImage} does not fit in this VM. ` + (disk
          ? "Free space on the disk image or use a larger one" : "Raise mem, or keep Docker's data on a disk image with disk"), { cause: error });
      });
    } finally {
      // Close from the host side, so the guest ends in CLOSED, not TIME_WAIT.
      agent.destroy();
      await relay.unforward(rule);
    }
  }


  try {
    const overlap = !!(restoreDir && relay);
    if (relay) {
      timing.begin("relay");
      const starting = relay.start(signal).then(() => {
        relay.exited.then(() => { if (relay.failure) fail(relay.failure); });
        relayReady = true;
        if (overlap && !signal.aborted) vm?.worker.postMessage({ type: "relay-ready", url: relay.wsUrl });
      });
      if (overlap) starting.catch(fail);
      else await wait(starting);
    }
    signal.throwIfAborted();
    timing.begin(destination ? "boot" : "worker-start");
    if (destination) log("Booting the guest");
    signal.throwIfAborted();
    keep = keeps && !packDigest ? await keepMemory(manifest, distDir, { signal }) : undefined;
    signal.throwIfAborted();
    vm = new SnapshotVM({ distDir, manifest, packDigest, netUrl: overlap && !relayReady ? null : relay?.wsUrl, restoreDir,
      profileDecode: timing.enabled, disk, jit, shareJit, keep });
    vm.on("log", log);
    vm.on("snapshot-phase", (phase, decode) => { if (!signal.aborted) timing.begin(phase, decode); });
    vm.on("error", fail);
    vm.on("halt", () => fail(new Error("Guest halted")));
    vm.start();
    keep = undefined; // the VM releases it when it stops
    const info = await wait(vm.ready);
    if (destination) {
      if (relay && (!info.docker || !info.ip)) throw new Error("Docker did not start");
      if (disk && info.data !== "disk") throw new Error(`The guest cannot mount ${disk.path}`);
      log("Guest ready");
      if (pull) {
        timing.begin("image-download");
        await wait(pullImage(info.ip, pull), Math.max(600000, setupTimeoutMs));
      }
      let output = "";
      if (setup !== undefined) {
        timing.begin("setup");
        output = await runSetup();
      }
      if (prepare) {
        timing.begin("prepare-host");
        await runPrepare(info.ip);
      }
      // Connections closed by the guest can stay in TIME_WAIT for a minute.
      if (relay) await wait(prepare ? closeRelayConnections(vm, 700) : closeRelayConnections(vm), prepare ? 120000 : 30000);
      timing.begin("capture");
      log("Saving the snapshot");
      const begin = performance.now();
      const data = await vm.capture(destination, AbortSignal.any([signal, AbortSignal.timeout(120000)]), disk && (async (dir, manifest) => {
        timing.begin("disk-copy");
        log("Copying the disk");
        const saved = { ...manifest, disk: await saveDisk(disk, dir, signal) };
        return { ...saved, id: identity(saved) };
      }));
      log(`Saved ${data.id} in ${Math.round(performance.now() - begin)} ms`);
      timing.begin("shutdown");
      await close();
      remember(destination);
      return { path: destination, id: data.id, output };
    }

    timing.begin("guest-clock");
    // Queue the guest job first. Binding the private Docker listener only
    // needs the saved IP, but using it must wait for the live relay session.
    const clockReady = syncGuest();
    const binding = relay?.forwardLocal(manifest.ip, 2375);
    binding?.catch(fail);
    await clockReady;
    if (relay) {
      timing.begin("network");
      await wait(relay.waitForIP(manifest.ip, signal));
      timing.begin("docker-api");
      const { host_port: port } = await wait(binding);
      apiPort = port;
      const containers = await wait(probeDocker(port, portMap, signal));
      // Clients look for published ports at the Docker host's address.
      let outside = port;
      // In this process, so a program that waits in execFileSync("docker", ...) cannot use it.
      if (apiAt !== undefined) {
        api = await startDockerProxy({ gate: relay?.requests, listenPort: apiAt, listenHost: bind, upstreamPort: port, vm, fastPullEnabled: true, cacheDir: layerCache, mapMounts: hostPaths(() => vm.shareDir, { snapshot: true }), change: config => { if (relay.sink) trustInContainer(config); },
          checkPorts: async id => forwards?.portProblem(id), choosePorts: autoForward ? portChooser({ bind }) : undefined });
        outside = api.address().port;
      } else if (bind !== "127.0.0.1") outside = (await wait(relay.forwardLocal(manifest.ip, 2375, bind))).host_port;
      dockerHost = `tcp://${bind}:${outside}`;
      log("Docker API ready");
      if (autoForward) {
        timing.begin("port-forwarding");
        forwards = new AutoForward({ relay, vmIp: manifest.ip, upstreamPort: port, bind, portMap, log });
        if (portMap.size) {
          checkPorts(portMap, containers);
          for (const [guest, host] of portMap) log(`Remapping localhost:${host} to VM port ${guest}`);
        }
        signal.throwIfAborted();
        // A test must not reach another VM's container on the same port.
        if (!portMap.size) await wait(forwards.reconcile());
        if (forwards.busy.size) {
          const ports = [...forwards.busy].join(", ");
          throw Object.assign(new Error(`port ${ports} on this computer is in use, perhaps by another VM from this snapshot`), { code: "EADDRINUSE" });
        }
        await wait(forwards.start(containers));
      }
    }
    signal.throwIfAborted();
    if (waitForReady) {
      timing.begin("application-ready");
      signal.throwIfAborted();
      await wait(Promise.resolve(waitForReady({ dockerHost, exec, endpoint, signal })));
      signal.throwIfAborted();
    }
    if (relay?.sink) await wait(relay.sink.trust(vm));
    const { checkpoint, reset, diff, list } = checkpoints({ vm, relay, ip: manifest.ip, dns: dns?.conf, disk, forwards: () => forwards, after: () => mountShared(vm) });
    async function pause() { await vm.pause(); }
    async function resume() {
      if (!vm.paused) return;
      await vm.resume();
      await vm.run("tdio clock 2>/dev/null || hwclock -s -u");
    }
    let entry;
    page = dashboard(async () => {
      const { startWeb } = await import("../web/server.mjs");
      const web = await startWeb({ vm, mem: manifest.mem ?? 1536, name: entry.name, docker: true, shutdown: close });
      // The saved state does not say these.
      const { json } = await dockerClient(apiPort)("GET", "/version");
      vm.info = { ...vm.info, ip: manifest.ip, docker: json?.Version, data: disk ? "disk" : "tmpfs" };
      web.setDockerPort(apiPort, forwards, api);
      vm.write(Buffer.from("\r"));
      return web;
    });
    if (relay) {
      // For tinydock list, exec and inspect. The VM also works without.
      const base = (manifest.title ?? path.basename(restoreDir)).replace(/[^a-z0-9_.-]+/gi, "-").replace(/^[^a-z0-9]+/i, "").slice(0, 30) || "snapshot";
      vm.links.ready({ ip: manifest.ip, docker: true });
      entry = await register({ base, name, info: () => ({ type: "vm", started: begun, dockerHost, shareDir: vm.shareDir, snapshot: restoreDir, network: relay.network, mock: relay.file, clockOffset: vm.clockOffset, busyPorts: busyPorts(forwards), vms: [{ state: vm.paused ? "paused" : "ready", mem: manifest.mem ?? 1536 }] }),
        capture: (_, ...args) => vm.watchPackets(...args),
        links: vm.links,
        session: () => {
          if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
          return openSession(vm, relay, manifest.ip);
        },
        actions: { ...relay.actions(vm), clock: clockAction(() => [vm]), share: shareAction(() => [vm]), web: () => page.open(), stop: async () => { setTimeout(close, 50); }, checkpoint: ({ name }) => wait(checkpoint({ name, compare: true })), checkpoints: options => wait(list(options)), diff: options => wait(diff(options)), reset: options => wait(reset(options)), pause, resume } }).catch(error => { if (name !== undefined) throw error; log(`not in tinydock list: ${error.message}`); });
      if (entry) closed.then(() => entry.close());
      signal.throwIfAborted();
    }
    return { name: entry?.name, dockerHost, exec, endpoint, checkpoint: name => wait(checkpoint({ name })), reset: (name, { clock } = {}) => wait(reset({ name, clock })), clock: when => setClock([vm], when), pause, resume, close, closed, [Symbol.asyncDispose]: close };
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    keep?.release();
    await close();
    throw reason;
  }
}
