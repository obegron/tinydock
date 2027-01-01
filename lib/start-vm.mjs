// A VM for a Node.js program: tinydock without its terminal. Runs in a process
// of its own, see start.mjs.
import { clockAction, setClock } from "./clock.mjs";
import { mountShared, shareAction } from "./shared-folder.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutoForward, busyPorts, hostPortProblem, portChooser } from "./autoforward.mjs";
import { dashboard } from "./web/open.mjs";
import { checkpoints, dockerReady } from "./checkpoints.mjs";
import { keepSystem } from "./keep-system.mjs";
import { chooseDiskDriver, dropUnused, lockDisk, prepareDisk } from "./disk.mjs";
import { checkEmulator, distOptions, MAX_GUEST_MEM, resolveBochs, resolveDist } from "./dist.mjs";
import { startDockerProxy } from "./docker-proxy.mjs";
import { offerCompose } from "./compose.mjs";
import { openSession } from "./exec.mjs";
import { chooseNameserver, chooseSearch } from "./host-dns.mjs";
import { hostPaths } from "./host-paths.mjs";
import { register } from "./registry.mjs";
import { readMocks } from "./mock.mjs";
import { networkRules, Relay, trustInContainer } from "./relay.mjs";
import { VM } from "./vm.mjs";

const check = (condition, message) => { if (!condition) throw new TypeError(message); };

export async function startVM(options = {}) {
  const { docker = true, mem = 1536, disk: file, diskSize = "20G", share, mock, network = mock === undefined ? undefined : "sink", jit, port = 0, bind = "127.0.0.1", name, dist = process.env.TINYDOCK_DIST, signal } = options;
  check(Number.isInteger(mem) && mem >= 64 && mem <= MAX_GUEST_MEM, `mem must be a whole number of MiB from 64 to ${MAX_GUEST_MEM}`);
  check(Number.isInteger(port) && port >= 0 && port < 65536, "port must be a number from 0 to 65535");
  check(mock === undefined || typeof mock === "string", "mock must be a file name");
  if (mock) readMocks(path.resolve(mock), { some: network !== "sink" });
  let egress;
  try { egress = networkRules(network, { mock: mock !== undefined }); } catch (error) { check(false, `network: ${error.message}`); }
  let shareDir = share === undefined ? undefined : path.resolve(share);
  check(!shareDir || fs.statSync(shareDir, { throwIfNoEntry: false })?.isDirectory(), `share: ${shareDir} is not a directory`);
  const log = message => { try { options.log?.(message); } catch {} };
  signal?.throwIfAborted();
  if (docker && port) {
    const problem = await hostPortProblem(port, "tcp", bind);
    if (problem) throw Object.assign(new Error(`cannot listen on ${bind}:${port}: ${problem}`), { code: problem });
  }

  const ended = Promise.withResolvers(), started = Date.now();
  let page, vm, relay, disk, lock, proxy, forwards, entry, closing;
  // failure: why the VM ended by itself. Without one, its data is written first.
  const close = failure => closing ??= (async () => {
    signal?.removeEventListener("abort", aborted);
    page?.close();
    await forwards?.stop().catch(() => {});
    proxy?.close();
    proxy?.closeAllConnections();
    let problem = failure;
    if (vm?.info && !vm.failure && !failure) {
      if (vm.paused) await vm.resume();
      const timer = Promise.withResolvers(), late = setTimeout(() => timer.reject(new Error("the VM did not shut down in time")), 120000);
      // Without a disk there is nothing to keep.
      if (disk) await Promise.race([vm.run("td-shutdown"), timer.promise]).catch(error => { problem = error; });
      clearTimeout(late);
    }
    await vm?.terminate();
    if (disk) {
      try { if (!disk.overlay) fs.fsyncSync(disk.fd); } finally { fs.closeSync(disk.fd); dropUnused(disk); lock?.close(); }
    }
    await relay?.stop();
    entry?.close();
    ended.resolve(problem);
    if (problem && !failure) throw problem;
  })();
  // A VM that runs still writes its data.
  const aborted = () => { close(vm?.info ? undefined : signal.reason).catch(() => {}); };

  try {
    checkEmulator();
    const distDir = await resolveDist({ ...distOptions(), explicit: dist, say: log }), bochsDir = await resolveBochs({ say: log });
    signal?.throwIfAborted();
    if (file !== undefined) {
      const { virtio } = chooseDiskDriver(undefined, distDir, bochsDir);
      disk = Object.assign(prepareDisk(file, diskSize), { virtio });
      lock = await lockDisk(disk);
    }
    const search = chooseSearch().list;
    relay = await new Relay({ env: { ...egress, DNS_SERVER_IP: chooseNameserver().ip }, network }).start(signal);
    vm = new VM({ distDir, mem, netUrl: relay.wsUrl, disk, shareDir, bochsDir, jit, cmdline: ["TD_AGENT=1", "TD_WEB=1", "TD_PORTRANGE=20000-29999",
      search.length && `TD_DNS_SEARCH=${search.join(",")}`, disk && `TD_DISK_SIZE=${disk.size}`, disk?.fresh && "TD_DISK_NEW=1", shareDir && "TD_SHARE=1", !docker && "NODOCKER=1"].filter(Boolean).join(" ") });
    vm.on("log", log);
    vm.on("error", error => close(error).catch(() => {}));
    vm.on("halt", () => close(vm.failure).catch(() => {}));
    vm.start();
    signal?.addEventListener("abort", aborted, { once: true });
    const info = await Promise.race([vm.ready, ended.promise.then(reason => { throw reason; })]);
    if (disk && info.data !== "disk") throw new Error(`cannot mount ${disk.path} in the VM`);
    if (relay.sink) await relay.sink.trust(vm);
    if (mock) await relay.setNetwork(vm, { file: path.resolve(mock) });
    let upstreamPort;
    if (!docker) {
      if (disk) await keepSystem(vm);
    } else {
      if (!info.docker || info.docker === "none") throw new Error("Docker did not start in the VM");
      vm.run(dockerReady).catch(() => {});
      ({ host_port: upstreamPort } = await relay.forwardLocal(info.ip, 2375));
      forwards = new AutoForward({ relay, vmIp: info.ip, upstreamPort, bind, log, warn: log });
      proxy = await startDockerProxy({ gate: relay.requests, listenPort: port, listenHost: bind, upstreamPort, vm, fastPullEnabled: true,
        cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers"), checkPorts: id => forwards.portProblem(id), mapMounts: hostPaths(() => shareDir), change: config => { if (relay.sink) trustInContainer(config); }, choosePorts: portChooser({ bind }) });
      await forwards.start();
    }
    const dockerHost = proxy && `tcp://${bind}:${proxy.address().port}`;
    const steps = checkpoints({ vm, relay, ip: info.ip, disk, forwards: () => forwards, after: () => mountShared(vm) });
    page = dashboard(async () => {
      const { startWeb } = await import("./web/server.mjs");
      const web = await startWeb({ vm, mem, name: entry.name, docker, shutdown: () => close().catch(() => {}) });
      if (upstreamPort) web.setDockerPort(upstreamPort, forwards, proxy);
      vm.write(Buffer.from("\r"));
      return web;
    });
    vm.links.ready({ ip: info.ip, docker });
    // A program that cannot write to the home folder can still have a VM.
    entry = await register({ base: "node", name, info: () => ({ type: "vm", started, dockerHost, shareDir, disk: disk?.path, network: relay.network, mock: relay.file, clockOffset: vm.clockOffset, busyPorts: busyPorts(forwards), vms: [{ state: vm.paused ? "paused" : "ready", mem }] }),
      capture: (_, ...args) => vm.watchPackets(...args),
      links: vm.links,
      session: () => {
        if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
        return openSession(vm, relay, info.ip);
      }, actions: { ...relay.actions(vm), clock: clockAction(() => [vm]), share: shareAction(() => [vm], dir => { shareDir = dir; }), web: () => page.open(), pause, resume, checkpoint: ({ name }) => steps.checkpoint({ name, compare: true }), checkpoints: steps.list, diff: steps.diff, reset: steps.reset, stop: async () => { setTimeout(() => close().catch(() => {}), 50); } } }).catch(error => { if (name !== undefined) throw error; log(`not in tinydock list: ${error.message}`); });

    async function exec(script) {
      check(typeof script === "string", "exec needs a shell script");
      const { rc, output } = await vm.run(`${offerCompose}\n${script}`);
      if (rc !== 0) throw Object.assign(new Error(`the command failed in the VM (${rc}): ${output}`), { code: "ERR_TINYDOCK_EXEC", exitCode: rc, output });
      return output;
    }
    async function endpoint(container, inside) {
      check(docker, "endpoint needs a VM with Docker");
      const response = await fetch(`http://127.0.0.1:${upstreamPort}/containers/${encodeURIComponent(container)}/json`);
      if (!response.ok) throw new Error(`there is no container ${container} in this VM`);
      const { HostConfig, NetworkSettings } = await response.json();
      const published = HostConfig?.NetworkMode === "host" ? inside : Number(NetworkSettings?.Ports?.[`${inside}/tcp`]?.[0]?.HostPort);
      if (!published) throw new Error(`container ${container} does not publish port ${inside}. Start it with -p ${inside}`);
      return { host: bind, port: (await relay.forwardLocal(info.ip, published, bind)).host_port };
    }
    async function pause() { await vm.pause(); }
    async function resume() {
      if (!vm.paused) return;
      await vm.resume();
      await vm.run("tdio clock 2>/dev/null || hwclock -s -u");
    }
    const stop = () => close();
    return { name: entry?.name, dockerHost, exec, endpoint, checkpoint: name => steps.checkpoint({ name }), reset: (name, { clock } = {}) => steps.reset({ name, clock }), clock: when => setClock([vm], when), pause, resume, close: stop, closed: ended.promise, [Symbol.asyncDispose]: stop };
  } catch (error) {
    await close(error).catch(() => {});
    throw error;
  }
}

// The other end is start.mjs. Without it, the VM has nobody left.
if (process.env.TINYDOCK_START && process.send) {
  delete process.env.TINYDOCK_START;
  const controller = new AbortController();
  let vm;
  const answer = (id, promise) => Promise.resolve(promise).then(result => process.send({ id, result }),
    error => process.send({ id, error: { name: error.name, message: error.message, code: error.code, exitCode: error.exitCode, output: error.output } })).catch(() => {});
  // Ctrl-C is for the program, which then closes the VM or ends.
  process.on("SIGINT", () => {});
  process.on("disconnect", async () => {
    if (vm) await vm.close().catch(() => {}); else controller.abort(new Error("the program ended"));
    process.exit();
  });
  process.on("message", async ({ id, method, args }) => {
    if (method === "abort") return controller.abort(new Error("aborted"));
    if (method !== "start") return answer(id, vm[method](...args));
    const starting = startVM({ ...args[0], signal: controller.signal, log: message => process.send({ log: message }, () => {}) });
    await answer(id, starting.then(started => {
      vm = started;
      vm.closed.then(reason => process.send({ closed: reason?.message ?? null }, () => process.exit()));
      return { name: vm.name, dockerHost: vm.dockerHost };
    }));
    if (!vm) process.exit(1);
  });
}
