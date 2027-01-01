// Several VMs that act as one Docker. They are nodes of a Docker swarm on a
// shared relay, behind the proxy in proxy.mjs.
import { clockAction } from "../clock.mjs";
import { mountShared, shareAction } from "../shared-folder.mjs";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AutoForward, busyPorts, portChooser } from "../autoforward.mjs";
import { checkpoints } from "../checkpoints.mjs";
import { chooseDiskDriver, lockDisk, prepareDisk } from "../disk.mjs";
import { chooseNameserver, chooseSearch } from "../host-dns.mjs";
import { HEAP_GUEST_MEM, jitOption } from "../dist.mjs";
import { dockerClient } from "../docker-proxy.mjs";
import { openSession } from "../exec.mjs";
import { hostPaths } from "../host-paths.mjs";
import { Relay, networkRules, trustInContainer } from "../relay.mjs";
import { fixtureKey } from "../snapshot/fixture.mjs";
import { compatibility, readManifest, runtimeCompatibility } from "../snapshot/format.mjs";
import { announce, closeRelayConnections, installDns, resolvConf } from "../snapshot/network.mjs";
import { SnapshotVM } from "../snapshot/runtime.mjs";
import { VM } from "../vm.mjs";
import { forget, keepMemory, memoryOf, sleeping, sleepKey, takeMemory, whyBoot } from "./sleep.mjs";
import { startClusterProxy } from "./proxy.mjs";
import { startMirror } from "./mirror.mjs";
import { K3S_VERSION, keepRunning, Kubernetes, kubernetesSteps, MIRROR_PORT, prepareVM, pullForPods, startKubernetes, startNode, startStopped, steps as counted } from "./k3s.mjs";

const cache = path.join(os.homedir(), ".cache", "tinydock");
// Networks of containers get addresses from here. Docker's own choice starts at
// 10.0.0.0/24, and its third network would be 10.0.2.0/24, where the VMs are.
const networks = "10.213.0.0/16";

export const MAX_NODES = 8;
// k3s has deadlines that the interpreter alone hardly meets, so translating
// does not wait until the computer is less busy: 0.6-1.3 s instead of 2 s and
// more for the same work next to 8 busy CPUs.
const K3S_JIT = { idle: 99, share: 0.7 };

// rootfs/init gives VM n of a cluster this address, and a name and a MAC.
const address = n => `10.0.2.${15 + n}`;

// Docker picks published ports from this range. All VMs share this computer's
// ports, so each has its own part, also those that are added later.
function guestOptions(n) {
  const size = 10000 / MAX_NODES;
  // The console is only used from the dashboard, where exit starts a new shell.
  return `TD_NODE=${n + 1} TD_WEB=1 COLORTERM=truecolor TD_PORTRANGE=${20000 + size * n}-${20000 + size * (n + 1) - 1}`;
}

// ports: { port at the gateway's address: server on this computer }
function startRelay(ports, network, mock, ipv6) {
  const HOST_PORTS = Object.entries(ports).filter(([, server]) => server).map(([port, server]) => `${port}:${server.address().port}`).join(",");
  return new Relay({ network, env: { IPV6_PEERS: ipv6?.manifest, ...networkRules(network, { mock: mock !== undefined }), ...(HOST_PORTS && { HOST_PORTS }), DNS_SERVER_IP: chooseNameserver().ip, ENABLE_VM_TO_VM: "true", MAX_CONNECTIONS_PER_IP: "64" } }).start();
}

async function guest(vm, script) {
  const { rc, output } = await vm.run(script);
  if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  return output.trim();
}

async function boot(vm, n) {
  const { ip, docker } = await vm.start().ready;
  if (!docker || docker === "none") throw new Error(`Docker did not start in VM ${n + 1}`);
  if (ip !== address(n)) throw new Error(`VM ${n + 1} has the address ${ip} instead of ${address(n)}`);
}
const booted = vms => Promise.all(vms.map(boot));

const swarmState = vm => guest(vm, "docker info -f '{{.Swarm.LocalNodeState}}'");
const joinToken = manager => guest(manager, "docker swarm join-token -q worker");
const joinWorker = (vm, n, token) => guest(vm, `docker swarm join --token ${token} --advertise-addr ${address(n)} ${address(0)}:2377`);

// One VM joins a cluster that runs already.
async function joinLater(manager, vm, n) {
  if (await swarmState(vm) === "inactive") await joinWorker(vm, n, await joinToken(manager));
  for (let i = 0; i < 60; i++) {
    if (await guest(manager, `docker node ls --format '{{.Hostname}} {{.Status}}' | grep -cx 'tinydock-${n + 1} Ready' || true`) !== "0") return;
    await sleep(1000);
  }
  throw new Error(`VM ${n + 1} did not join the cluster`);
}

// VMs with disks are still nodes after a reboot. Only new ones join.
async function join(vms) {
  const states = await Promise.all(vms.map(swarmState));
  const [manager, ...workers] = vms;
  if (states[0] === "inactive") {
    if (states.some(state => state !== "inactive")) throw new Error("VM 1 has lost its cluster. Its disk does not belong to the others");
    // Swarm certificates last 90 days, and nodes check them when they
    // reconnect. That is too short for a snapshot or a disk that is not used
    // for a while. swarm init --cert-expiry does not change the first node's
    // own certificate, so issue them again before others join.
    await guest(manager, `docker swarm init --advertise-addr ${address(0)} --default-addr-pool ${networks} >/dev/null &&
      docker swarm ca --rotate --quiet --cert-expiry 87600h`);
  }
  if (states.slice(1).includes("inactive")) {
    const token = await joinToken(manager);
    await Promise.all(workers.map((vm, i) => states[i + 1] === "inactive" && joinWorker(vm, i + 1, token)));
  }
  // A worker that comes back needs a moment to find the manager.
  let ready;
  for (let i = 0; i < 60; i++) {
    ready = await guest(manager, "docker node ls --format '{{.Status}}' | grep -c Ready || true");
    if (Number(ready) >= vms.length) return;
    await sleep(1000);
  }
  throw new Error(`Only ${ready} of ${vms.length} VMs joined the cluster`);
}

// prepare(vms, relay, log) can start more in the VMs before they are saved.
export async function saveCluster(dir, { dist, nodes, mem, jit, k3s, prepare, log = () => {} }) {
  fs.mkdirSync(dir, { mode: 0o700 });
  let vms = [];
  const step = k3s ? counted(kubernetesSteps(nodes) + 3, log) : log;
  const mirror = k3s ? await imageMirror(n => vms[n], log) : undefined;
  const relay = await startRelay({ [MIRROR_PORT]: mirror });
  vms = Array.from({ length: nodes }, (_, n) => new SnapshotVM({ distDir: dist, netUrl: relay.wsUrl, jit,
    manifest: { ...compatibility(dist), docker: true, mem }, guestOptions: guestOptions(n) }));
  try {
    if (k3s) step(`Booting ${nodes === 1 ? "the VM" : `${nodes} VMs`}`);
    await booted(vms);
    step("Joining the VMs");
    await join(vms);
    await prepare?.(vms, relay, step);
    if (k3s) step("Saving the cluster");
    for (const vm of vms) for (const name of [...vm.files]) vm.unshareFile(name);
    await Promise.all(vms.map(vm => closeRelayConnections(vm)));
    // A saved VM never runs on, so the others only see a pause.
    await Promise.all(vms.map((vm, n) => vm.capture(path.join(dir, String(n + 1)), AbortSignal.timeout(120000))));
  } finally {
    await Promise.all(vms.map(vm => vm.terminate()));
    await relay.stop();
    mirror?.close();
  }
}

function imageMirror(vm, log) {
  return startMirror({ cacheDir: path.join(cache, "layers"), log, share: (n, name, file) => vm(n)?.shareFile(file, undefined, name) });
}

// Where the snapshot of a cluster without data is, or will be.
function snapshotPlace({ dist, nodes = 2, mem = 3072, type }) {
  const k3s = type === "k3s", root = path.join(cache, "cluster"), size = `${k3s ? "k3s-" : ""}${nodes}x${mem}-`;
  const name = size + fixtureKey({ dist, nodes, mem, version: 5, ...(k3s && { k3s: K3S_VERSION, node: 2 }) }), dir = path.join(root, name);
  return { k3s, root, size, dir };
}
export const isPrepared = options => fs.existsSync(snapshotPlace(options).dir);

// A cluster without data, saved on first use.
export async function readySnapshot({ dist, nodes = 2, mem = 3072, type, log }) {
  const { k3s, root, size, dir } = snapshotPlace({ dist, nodes, mem, type });
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Another size or type can be prepared at the same time.
  const fd = fs.openSync(path.join(root, `lock-${size}`), "a", 0o600);
  let lock;
  try {
    for (let told = false; !(lock = await lockDisk({ fd, path: root }).catch(error => { if (error.code !== "EBUSY") throw error; })); told = true) {
      if (!told) log("Waiting for another tinydock that prepares the same cluster");
      await sleep(250);
    }
    if (fs.existsSync(dir)) return dir;
    log(`Preparing the cluster for its first use${k3s ? ", which takes several minutes" : ""}. Later starts take seconds`);
    const partial = path.join(root, `partial-${size}`);
    fs.rmSync(partial, { recursive: true, force: true });
    await saveCluster(partial, { dist, nodes, mem, log, ...(k3s && { k3s, jit: K3S_JIT, prepare: startKubernetes }) });
    for (const entry of fs.readdirSync(root)) if (entry.startsWith(size)) fs.rmSync(path.join(root, entry), { recursive: true });
    fs.renameSync(partial, dir);
    return dir;
  } finally {
    lock?.close();
    fs.closeSync(fd);
  }
}

// One image for each VM. The number of images is the size of the cluster.
export function clusterDisks(dir, nodes) {
  const existing = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^vm\d+\.img$/.test(name)).length : 0;
  for (let n = 1; n <= existing; n++) {
    if (!fs.existsSync(path.join(dir, `vm${n}.img`))) throw new Error(`${dir} has no vm${n}.img, but later ones`);
  }
  const count = nodes ?? (existing || 2);
  if (count < existing) throw new Error(`${dir} holds a cluster of ${existing} VMs, which cannot shrink to ${count}`);
  return Array.from({ length: count }, (_, n) => path.join(dir, `vm${n + 1}.img`));
}

// A directory with disks belongs to one type of cluster.
export function clusterType(dir, wanted) {
  const file = dir && path.join(dir, "cluster.json");
  const saved = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).type : file && fs.existsSync(path.join(dir, "vm1.img")) ? "swarm" : undefined;
  if (saved && wanted && saved !== wanted) throw new Error(`${dir} holds a cluster of type ${saved === "swarm" ? "docker" : saved}, not ${wanted === "swarm" ? "docker" : wanted}`);
  return saved ?? wanted ?? "swarm";
}

// The dashboard's view of the port forwarding in all VMs. members can change.
function combined(members, bind) {
  const list = () => members.map(({ forwards }) => forwards).filter(Boolean);
  const lookup = name => ({ get: id => list().map(forward => forward[name].get(id)).find(Boolean) });
  return { bind, byContainer: lookup("byContainer"), failed: lookup("failed"),
    portProblem: async id => (await Promise.all(list().map(forward => forward.portProblem(id)))).find(Boolean) ?? null };
}

// The dashboard uses Docker on 127.0.0.1, whatever address clients use.
async function localPort(bind, port) {
  if (["127.0.0.1", "0.0.0.0"].includes(bind)) return { port, close() {} };
  const server = net.createServer(socket => {
    const up = net.connect(port, bind);
    for (const [from, to] of [[socket, up], [up, socket]]) from.pipe(to).on("error", () => from.destroy());
    socket.on("close", () => up.destroy());
    up.on("close", () => socket.destroy());
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => server.close() };
}

// openWeb({ vms, mem }) starts the dashboard before the VMs run.
// from: the directory of a sleeping cluster. This one is a copy of it, and
// keeps its changes in RAM. Any number of copies can run at the same time.
export async function startCluster({ ipv6, ingressPort, dist, bochsDir, type, nodes, mem, disk: diskDir, diskSize = "20G", from, shareDir, network, mock, jit, bind = "127.0.0.1", port = 0,
  kubeconfig, reboot, openWeb, onWake = () => {}, log = () => {}, warn = log }) {
  if (!/\bcluster:\s*1,/.test(fs.readFileSync(path.join(dist, "tinydock.cfg"), "utf8"))) {
    throw new Error("a cluster needs a newer VM image. Build it with ./build.sh, or use a newer release");
  }
  let original;
  if (from) {
    original = sleeping(from);
    if (!original) throw new Error(`no cluster sleeps in ${from}. If it is running, stop it with Ctrl-C. Otherwise start it with --disk ${from} first`);
    ({ nodes, mem, shareDir } = original);
    if (shareDir && !fs.existsSync(shareDir)) throw new Error(`its containers use the folder ${shareDir}, which does not exist`);
  }
  type = clusterType(diskDir ?? from, type);
  const k3s = type === "k3s";
  if (k3s && !/\bkubernetes:\s*1,/.test(fs.readFileSync(path.join(dist, "tinydock.cfg"), "utf8"))) {
    throw new Error("Kubernetes needs a newer VM image. Build it with ./build.sh, or use a newer release");
  }
  nodes = diskDir ? clusterDisks(diskDir, nodes).length : nodes ?? 2;
  if (diskDir && k3s) {
    fs.mkdirSync(diskDir, { recursive: true });
    fs.writeFileSync(path.join(diskDir, "cluster.json"), JSON.stringify({ type }) + "\n");
  }
  mem ??= diskDir && !k3s ? 1536 : 3072;
  if (k3s && jitOption(jit, bochsDir)) jit = K3S_JIT;
  // The snapshot of a new cluster has no disk. Boot instead.
  const fresh = !original && !!diskDir;
  // members[n] is VM n + 1, also while it is shut down.
  // state: starting, running, stopping or off
  const members = Array.from({ length: nodes }, (_, n) => ({ number: n + 1, state: "starting" }));
  const keepsNode = new Set(); // VMs that are shut down and come back as the same Kubernetes node
  const failure = Promise.withResolvers(); // a VM or the relay stopped by itself
  // Starting Kubernetes or a large app takes minutes. So a cluster with disks
  // does not shut down with tinydock, but sleeps (sleep.mjs).
  const sleeps = !!diskDir && mem <= HEAP_GUEST_MEM;
  let bootedAt = Date.now(), waking;
  let clockOffset = 0;
  let relay, mirror, gate, proxy, web, local, kube, closing, changing;

  // Nothing can write to the original while a copy uses it.
  async function openOriginal(member) {
    member.disk = { ...prepareDisk(path.join(from, `vm${member.number}.img`), undefined, { readOnly: true }), virtio: true };
    member.lock = await lockDisk(member.disk, { shared: true, onLost: error => failure.resolve(error) });
  }

  async function openDisk(member) {
    if (!diskDir) return;
    const file = path.join(diskDir, `vm${member.number}.img`), { virtio } = chooseDiskDriver("virtio", dist, bochsDir);
    member.disk = { ...prepareDisk(file, diskSize), virtio };
    member.lock = await lockDisk(member.disk);
  }

  const search = chooseSearch().list;
  const peerUrl = n => ipv6 ? ipv6.url(relay.wsUrl, n) : relay.wsUrl;
  function bootable({ disk }, n) {
    if (sleeps) {
      return new SnapshotVM({ distDir: dist, netUrl: peerUrl(n), disk, shareDir, jit, manifest: { ...compatibility(dist), docker: true, mem },
        guestOptions: [guestOptions(n), shareDir && "TD_SHARE=1", search.length && `TD_DNS_SEARCH=${search.join(",")}`].filter(Boolean).join(" ") });
    }
    return new VM({ distDir: dist, bochsDir, mem, netUrl: peerUrl(n), disk: disk ?? null, shareDir: shareDir ?? null, jit,
      cmdline: ["TD_AGENT=1", guestOptions(n), search.length && `TD_DNS_SEARCH=${search.join(",")}`, shareDir && "TD_SHARE=1",
        disk && `TD_DISK_SIZE=${disk.size}`, disk?.fresh && "TD_DISK_NEW=1"].filter(Boolean).join(" ") });
  }

  function use(member, vm) {
    vm.on("error", () => {});
    for (const event of ["exit", "halt"]) vm.once(event, () => {
      if (member.state === "running" && !closing) failure.resolve(new Error(`VM ${member.number} stopped: ${vm.failure?.message}`));
    });
    member.vm = vm;
    vm.clockOffset = clockOffset;
  }

  function checkDisk({ disk, vm }) {
    if (disk && vm.info.data !== "disk") throw new Error(`cannot mount ${disk.path}`);
  }

  // Docker's API and the published ports of one VM.
  async function connect(member) {
    const ip = address(member.number - 1);
    const { id, host_port } = await relay.forwardLocal(ip, 2375);
    Object.assign(member, { rule: id, port: host_port });
    member.forwards = new AutoForward({ relay, vmIp: ip, upstreamPort: host_port, bind, log, warn });
    await member.forwards.start();
  }

  // Ends one VM and gives back what it uses. Returns what went wrong.
  async function halt(member, { clean }) {
    const { vm, disk, lock, forwards, rule, number } = member, problems = [];
    await forwards?.stop().catch(() => {});
    if (clean && vm && !vm.failure) {
      const timer = new AbortController();
      await Promise.race([guest(vm, "td-shutdown"), sleep(120000, undefined, { signal: timer.signal })
        .then(() => { throw new Error("it took too long"); })]).catch(error => problems.push(`VM ${number} did not shut down cleanly: ${error.message}`));
      timer.abort();
    }
    await vm?.terminate();
    if (disk?.overlay) fs.closeSync(disk.fd);
    else if (disk) {
      try { fs.fsyncSync(disk.fd); } catch (error) { problems.push(`cannot flush ${disk.path}: ${error.message}`); }
      fs.closeSync(disk.fd);
    }
    lock?.close();
    if (rule !== undefined) await relay?.unforward(rule);
    Object.assign(member, { vm: undefined, disk: undefined, lock: undefined, forwards: undefined, rule: undefined, port: undefined });
    return problems;
  }

  const sleepSettings = () => ({ k3s, key: sleepKey({ dist, mem, version: k3s ? K3S_VERSION : undefined, shareDir }), disks: members.map(({ disk }) => disk) });

  // Returns whether the cluster sleeps now. Otherwise it still has to shut down.
  async function fallAsleep() {
    if (!sleeps || !proxy || members.some(({ state, vm }) => state !== "running" || vm.failure)) return false;
    let touched = false;
    try {
      const { bavail, bsize } = fs.statfsSync(diskDir);
      if (bavail * bsize < members.length * mem * 2 ** 20) throw new Error("there is not enough free space for their memory");
      const vms = members.map(({ vm }) => vm);
      await Promise.all(members.map(({ forwards }) => forwards?.stop().catch(() => {})));
      for (const vm of vms) for (const name of [...vm.files]) vm.unshareFile(name);
      // If the memory cannot be used later, the disks are as after a power cut.
      await Promise.all(vms.map(async vm => { await closeRelayConnections(vm); await guest(vm, "sync"); }));
      for (const end = Date.now() + 10000; vms.some(vm => vm.jobs.size);) {
        if (Date.now() > end) throw new Error("they are still busy");
        await sleep(50);
      }
      await keepMemory(diskDir, { ...sleepSettings(), booted: bootedAt }, async dir => {
        touched = true;
        await Promise.all(vms.map((vm, n) => vm.capture(memoryOf(dir, n + 1), AbortSignal.timeout(120000))));
      });
      return true;
    } catch (error) {
      warn(`cannot save the memory of the VMs: ${error.message}. The next start takes longer`);
      return touched;
    }
  }

  let powerCut = false;
  async function stop() {
    if (powerCut) await Promise.all(members.map(({ vm }) => vm?.terminate()));
    web?.close();
    local?.close();
    kube?.stop();
    mirror?.close();
    gate?.close();
    proxy?.closeAllConnections();
    proxy?.close();
    if (!powerCut) await resume().catch(() => {});
    // A VM that is being added has nothing to save yet. Its start then fails
    // and cleans up. One that is shutting down needs to finish.
    if (changing) {
      for (const { state, vm } of members) if (state === "starting") vm?.terminate();
      await changing.catch(() => {});
    }
    const asleep = !powerCut && await fallAsleep();
    const problems = (await Promise.all(members.map(member =>
      halt(member, { clean: fresh && !asleep && !powerCut && member.state === "running" })))).flat();
    await relay?.stop();
    if (problems.length) throw new Error(problems.join("\n"));
  }
  const close = () => closing ??= stop();

  const isPaused = () => members.some(({ vm }) => vm?.paused);
  function checkPaused() { if (isPaused()) throw new Error(`${members.every(({ vm }) => !vm || vm.paused) ? "the VMs are" : `VM ${members.find(({ vm }) => vm?.paused).number} is`} paused. Continue with tinydock resume`); }
  async function resume(number) {
    const vms = members.flatMap(({ vm, number: own }) => vm?.paused && (!number || number === own) ? [vm] : []);
    await Promise.all(vms.map(vm => vm.resume()));
    return vms;
  }

  // One change at a time. They share the swarm and the list of VMs.
  async function change(action) {
    if (closing) throw new Error("The cluster is shutting down");
    checkPaused();
    if (changing) throw new Error("A VM is starting or shutting down, or a checkpoint is on its way. Try again when that is done");
    changing = action();
    try { return await changing; } finally { changing = undefined; }
  }

  async function startVM(member) {
    const n = member.number - 1, [{ vm: manager }] = members;
    const needed = mem + 512, free = os.freemem() / 2 ** 20;
    if (free < needed) throw new Error(`Not enough free memory for another VM: it needs about ${needed} MiB, and ${Math.floor(free)} MiB is free`);
    const started = performance.now();
    let joined = false, created;
    member.state = "starting";
    if (!members.includes(member)) members.push(member);
    try {
      await openDisk(member);
      created = member.disk?.fresh && member.disk.path;
      use(member, bootable(member, n));
      web?.setVM(n, member.vm);
      await boot(member.vm, n);
      checkDisk(member);
      joined = true;
      await joinLater(manager, member.vm, n);
      if (k3s) {
        const known = keepsNode.has(member.number);
        if (!known) await kube.forget(n);
        await prepareVM(relay, member.vm, n);
        await startNode(kube, manager, member.vm, n);
        if (known) await kube.schedule(n, true);
        keepsNode.delete(member.number);
      }
      if (ipv6) await guest(member.vm, ipv6.setup(n));
      await connect(member);
      if (k3s) await keepRunning(dockerClient(member.port), n);
      if (relay.sink) await relay.sink.trust(trusting(member));
      if (closing) throw new Error("The cluster is shutting down");
      proxy.addNode(member);
      member.state = "running";
    } catch (error) {
      await halt(member, { clean: joined && !!member.disk && !closing });
      member.state = "off";
      web?.setVM(n, undefined);
      // The disk was made a moment ago and holds nothing.
      if (created && !joined) {
        fs.rmSync(created, { force: true });
        if (n === members.length - 1) members.pop();
      }
      throw new Error(`VM ${n + 1} did not start: ${error.message}`, { cause: error });
    }
    const message = `VM ${n + 1} is ready after ${((performance.now() - started) / 1000).toFixed(0)} s`;
    log(message);
    return message;
  }

  async function stopVM(member) {
    const { number, vm } = member, [{ vm: manager }] = members, keep = !!diskDir;
    member.state = "stopping";
    let problems;
    // Not a reason to keep the VM: Kubernetes also copes with nodes that vanish.
    await kube?.drain(number - 1).catch(error => warn(`cannot move the pods of VM ${number}: ${error.message}`));
    if (kube && keep) keepsNode.add(number);
    try {
      await proxy.removeNode(member, { keep });
      if (!keep) await guest(vm, "docker swarm leave").catch(() => {});
    } finally {
      problems = await halt(member, { clean: fresh });
      member.state = "off";
      web?.setVM(number - 1, undefined);
    }
    if (kube && !keep) await kube.forget(number - 1).catch(error => problems.push(error.message));
    // Its data is gone, so it comes back as a new node.
    if (!keep) await guest(manager, `docker node ls -q --filter name=tinydock-${number} | xargs -r docker node rm --force`).catch(error => problems.push(error.message));
    if (problems.length) throw new Error(problems.join("\n"));
    const message = `VM ${number} is shut down` + (keep ? ". Its data is still on its disk" : "");
    log(message);
    return message;
  }

  function pick(number, state) {
    const member = members[number - 1];
    if (!member) throw new Error(`There is no VM ${number}`);
    if (member.state !== state) throw new Error(`VM ${number} is ${{ off: "shut down", starting: "starting", stopping: "shutting down" }[member.state] ?? "running"} already`);
    return member;
  }
  // All have one way out, so its rules and answers are for the whole cluster.
  // A Kubernetes node is a container with a list of certificates of its own, and
  // pods mount that one. In place, because they can have done so already.
  const list = "/etc/ssl/certs/ca-certificates.crt";
  const trusting = ({ number, vm }) => ({ run: script => vm.run(k3s ? `${script}\ndocker exec -i k3s-${number} sh -c 'cat >${list}' <${list}` : script) });
  const everyVM = { run: script => Promise.all(members.filter(({ state }) => state === "running").map(member => trusting(member).run(script))) };
  const control = {
    get network() { return relay.network; },
    get mock() { return relay.file; },
    get busyPorts() { return busyPorts(...members.map(({ forwards }) => forwards)); },
    traffic: (action, options) => relay.actions(everyVM, checkPaused)[action](options),
    // Of all VMs at one moment. No VM can start or shut down meanwhile.
    checkpoint: options => change(() => steps.checkpoint(options)),
    reset: options => change(() => steps.reset(options)),
    diff: options => change(() => steps.diff(options)),
    checkpoints: options => change(() => steps.list(options)),
    clock: options => change(() => clockAction(() => members.flatMap(({ state, vm }) => state === "running" ? [vm] : []), offset => { clockOffset = offset; })(options)),
    share: options => change(() => {
      if (k3s && (options.dir || options.off)) throw new Error("a Kubernetes cluster needs its folder at the start: tinydock cluster --type k3s --share DIR");
      return shareAction(() => members.flatMap(({ state, vm }) => state === "running" ? [vm] : []), dir => { shareDir = dir; })(options);
    }),
    pull: images => {
      if (!k3s) throw new Error("this cluster has no Kubernetes. docker pull brings an image to all its VMs");
      checkPaused();
      return pullForPods(members.filter(({ state }) => state === "running"), images);
    },
    get shareDir() { return shareDir; },
    get clockOffset() { return clockOffset; },
    // vm: only this one. The others see a machine that is lost, and later comes back.
    pause: ({ vm: number } = {}) => change(async () => {
      if (number && members[number - 1]?.state !== "running") throw new Error(`there is no VM ${number} that runs`);
      const running = members.filter(({ state, number: own }) => state === "running" && (!number || Number(number) === own));
      await proxy.remember(running);
      try { await Promise.all(running.map(({ vm }) => vm.pause())); } catch (error) { await resume(); throw error; }
    }),
    resume: async ({ vm: number } = {}) => { for (const vm of await resume(Number(number))) await vm.run("tdio clock 2>/dev/null || hwclock -s -u"); },
    cutPower() { powerCut = true; },
    get kubernetes() { return kube; },
    list: () => members.map(({ number, state, vm }) => ({ vm: number, state: vm?.paused ? "paused" : state })),
    // A connection for a command or shell, see lib/exec.mjs.
    session: async number => {
      const { state, vm } = members[number - 1] ?? {};
      if (state !== "running") throw new Error(`VM ${number} is not running`);
      if (vm.paused) throw new Error(`VM ${number} is paused. Continue with tinydock resume`);
      return openSession(vm, relay, address(number - 1));
    },
    capture: (number, ...args) => {
      const { state, vm } = members[number - 1] ?? {};
      if (state !== "running") throw new Error(`VM ${number} is not running`);
      return vm.watchPackets(...args);
    },
    add: () => change(async () => {
      if (members.length === MAX_NODES) throw new Error(`A cluster has at most ${MAX_NODES} VMs`);
      return startVM({ number: members.length + 1 });
    }),
    start: number => change(async () => startVM(pick(number, "off"))),
    stop: number => change(async () => {
      const member = pick(number, "running");
      if (number === 1) throw new Error("VM 1 manages the cluster, so it runs as long as the cluster does");
      return stopVM(member);
    }),
  };

  const steps = checkpoints({ target: everyVM,
    // Not only what the relay forwards: VMs also connect to servers here.
    quiet() { proxy.closeAllConnections(); mirror?.closeIdleConnections(); },
    async after() {
      clockOffset = members[0].vm.clockOffset ?? 0; // reset --clock
      kube?.refresh();
      if (!k3s) await Promise.all(members.flatMap(({ state, vm }) => state === "running" ? [mountShared(vm)] : []));
    },
    relay: { get requests() { return relay.requests; }, closeConnections: () => relay.closeConnections(), forgetIP: ip => relay.forgetIP(ip), waitForIP: ip => relay.waitForIP(ip), afterReset: target => relay.afterReset(target) },
    members: () => members.flatMap(({ number, state, vm, disk, forwards }) => state === "running" ? [{ number, vm, disk, forwards, ip: address(number - 1) }] : []) });

  let snapshot;
  try {
    // Preparing k3s takes minutes, so the dashboard opens before and tells.
    if (k3s) web = await openWeb?.({ vms: [], mem });
    const say = log;
    log = message => { web?.setProgress?.(message); say(message); };
    if (original) {
      for (const member of members) await openOriginal(member);
      const reason = whyBoot(from, sleepSettings());
      if (reason !== null) throw new Error(`cannot copy ${from}, because ${reason ?? "it does not sleep any more"}. Start it once with --disk ${from}, start its containers and stop it with Ctrl-C`);
      snapshot = original.dir;
    } else if (!fresh) snapshot = await readySnapshot({ dist, nodes, mem, type, log });
    for (const member of members) if (!original) await openDisk(member);
    if (sleeps) {
      const reason = reboot ? "of --reboot" : whyBoot(diskDir, sleepSettings());
      if (reason === null) { waking = takeMemory(diskDir); onWake(); }
      else if (reason) log(`Booting instead of waking up, because ${reason}`);
    }
    if (diskDir && !waking) forget(diskDir);
    mirror = k3s ? await imageMirror(n => members[n]?.vm, log) : undefined;
    // Containers reach the Docker API here through a socket (rootfs/init). The
    // relay needs its port before there is an API.
    gate = net.createServer(socket => proxy ? proxy.emit("connection", socket) : socket.destroy());
    await new Promise((resolve, reject) => gate.once("error", reject).listen(0, "127.0.0.1", resolve));
    relay = await startRelay({ [MIRROR_PORT]: mirror, 2375: gate }, network, mock, ipv6);
    relay.exited.then(() => failure.resolve(relay.failure));
    const dns = resolvConf(chooseNameserver().ip, search);
    for (const [n, member] of members.entries()) {
      const restoreDir = waking ? memoryOf(waking.dir, n + 1) : snapshot && memoryOf(snapshot, n + 1);
      use(member, restoreDir ? new SnapshotVM({ distDir: dist, manifest: readManifest(restoreDir, runtimeCompatibility(dist)), restoreDir, netUrl: peerUrl(n), disk: member.disk, shareDir, jit })
        : bootable(member, n));
    }
    const vms = members.map(({ vm }) => vm);
    if (web) vms.forEach((vm, n) => web.setVM(n, vm));
    else web = await openWeb?.({ vms, mem });
    if (fresh && !waking) {
      const step = k3s ? counted(kubernetesSteps(nodes) + 1, log) : log;
      step(`Booting ${nodes === 1 ? "the VM" : `${nodes} VMs`}`);
      await booted(vms);
      for (const member of members) {
        member.state = "running";
        checkDisk(member);
      }
      await join(vms);
      if (k3s) await startKubernetes(vms, relay, step);
    } else {
      await Promise.all(vms.map(async (vm, n) => {
        await vm.start().ready;
        await guest(vm, `tdio reseed && { tdio clock || hwclock -s -u; } || exit 1\n${installDns(dns)}\n(${announce(address(n))}\nexit 1)`);
        await relay.waitForIP(address(n));
        // The snapshot of a new cluster has no folder yet.
        if (shareDir) await mountShared(vm);
        members[n].state = "running";
      }));
    }
    if (ipv6) await Promise.all(vms.map((vm, n) => guest(vm, ipv6.setup(n))));
    if (waking) {
      bootedAt = waking.booted;
      forget(diskDir);
    }
    if (relay.sink) await relay.sink.trust(everyVM);
    if (mock) await relay.setNetwork(everyVM, { file: mock });
    await Promise.all(members.map(connect));
    proxy = await startClusterProxy({ gate: relay.requests, nodes: members, host: bind, port, cacheDir: path.join(cache, "layers"), log,
      mapMounts: hostPaths(() => shareDir), change: config => { if (relay.sink) trustInContainer(config); }, choosePorts: portChooser({ bind }) });
    if (k3s) {
      kube = new Kubernetes({ relay, host: /^127\./.test(bind) ? bind : "127.0.0.1", log, warn });
      const name = ["kubeconfig", bind !== "127.0.0.1" && bind, proxy.address().port !== 2375 && proxy.address().port].filter(Boolean).join("-").replaceAll(":", "_");
      await kube.connect(members[0].vm, kubeconfig ?? path.join(cache, "k3s", name), ingressPort);
      await Promise.all(members.map(({ docker }, n) => startStopped(docker, n)));
      // Their last reports are from before the VMs were saved. The clocks of
      // the VMs follow this one.
      await Promise.all(members.map((_, n) => kube.nodeReady(n, Date.now() / 1000)));
      await Promise.all(members.map(({ docker }, n) => keepRunning(docker, n)));
      // Without this, nodes that were shut down on their own in an earlier
      // session would stay out of use.
      if (diskDir) await Promise.all(members.map((_, n) => kube.schedule(n, true)));
    }
    // Also later, for a cluster that was started without a dashboard.
    const attach = async () => {
      if (!fresh || waking || !openWeb) {
        // The saved state does not say these. Enter brings back the prompt.
        const { json } = await members[0].docker("GET", "/version");
        for (const { vm } of members) {
          if (!vm?.info) continue;
          Object.assign(vm.info, { docker: json?.Version, data: diskDir ? "disk" : "tmpfs" });
          vm.write(Buffer.from("\r"));
        }
      }
      local = await localPort(bind, proxy.address().port);
      web.setCluster(control);
      web.setDockerPort(local.port, combined(members, bind), proxy);
    };
    if (web) await attach();
    control.dashboard = async open => {
      if (!web) {
        web = await open({ vms: members.map(({ vm }) => vm), mem });
        await attach();
      }
      return web;
    };
    return { dockerHost: `tcp://${bind}:${proxy.address().port}`, nodes, mem, type, kubeconfig: kube?.file, ingressPort: kube?.ingressPort, close, control, failed: failure.promise };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
