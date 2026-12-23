// Several VMs that act as one Docker. They are nodes of a Docker swarm on a
// shared relay, behind the proxy in proxy.mjs.
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AutoForward } from "../autoforward.mjs";
import { chooseDiskDriver, lockDisk, prepareDisk } from "../disk.mjs";
import { chooseNameserver, chooseSearch } from "../host-dns.mjs";
import { hostPaths } from "../host-paths.mjs";
import { Relay } from "../relay.mjs";
import { fixtureKey } from "../snapshot/fixture.mjs";
import { compatibility, readManifest, runtimeCompatibility } from "../snapshot/format.mjs";
import { announce, closeRelayConnections, installDns, resolvConf } from "../snapshot/network.mjs";
import { SnapshotVM } from "../snapshot/runtime.mjs";
import { VM } from "../vm.mjs";
import { startClusterProxy } from "./proxy.mjs";

const cache = path.join(os.homedir(), ".cache", "tinydock");
// Networks of containers get addresses from here. Docker's own choice starts at
// 10.0.0.0/24, and its third network would be 10.0.2.0/24, where the VMs are.
const networks = "10.213.0.0/16";

// rootfs/init gives VM n of a cluster this address, and a name and a MAC.
const address = n => `10.0.2.${15 + n}`;

// Docker picks published ports from this range. All VMs share this computer's
// ports, so each has its own part.
function guestOptions(n, nodes) {
  const size = Math.floor(10000 / nodes);
  // The console is only used from the dashboard, where exit starts a new shell.
  return `TD_NODE=${n + 1} TD_WEB=1 COLORTERM=truecolor TD_PORTRANGE=${20000 + size * n}-${20000 + size * (n + 1) - 1}`;
}

function startRelay() {
  return new Relay({ env: { DNS_SERVER_IP: chooseNameserver().ip, ENABLE_VM_TO_VM: "true", MAX_CONNECTIONS_PER_IP: "64" } }).start();
}

async function guest(vm, script) {
  const { rc, output } = await vm.run(script);
  if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  return output.trim();
}

async function booted(vms) {
  const infos = await Promise.all(vms.map(vm => vm.start().ready));
  for (const [n, { ip, docker }] of infos.entries()) {
    if (!docker || docker === "none") throw new Error(`Docker did not start in VM ${n + 1}`);
    if (ip !== address(n)) throw new Error(`VM ${n + 1} has the address ${ip} instead of ${address(n)}`);
  }
}

// VMs with disks are still nodes after a reboot. Only new ones join.
async function join(vms) {
  const states = await Promise.all(vms.map(vm => guest(vm, "docker info -f '{{.Swarm.LocalNodeState}}'")));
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
    const token = await guest(manager, "docker swarm join-token -q worker");
    await Promise.all(workers.map((vm, i) => states[i + 1] === "inactive" &&
      guest(vm, `docker swarm join --token ${token} --advertise-addr ${address(i + 1)} ${address(0)}:2377`)));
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

const apiPort = async (relay, n) => (await relay.forwardLocal(address(n), 2375)).host_port;

export async function saveCluster(dir, { dist, nodes, mem, log = () => {} }) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const relay = await startRelay();
  const vms = Array.from({ length: nodes }, (_, n) => new SnapshotVM({ distDir: dist, netUrl: relay.wsUrl,
    manifest: { ...compatibility(dist), docker: true, mem }, guestOptions: guestOptions(n, nodes) }));
  try {
    await booted(vms);
    log("Joining the VMs");
    await join(vms);
    await Promise.all(vms.map(vm => closeRelayConnections(vm)));
    // A saved VM never runs on, so the others only see a pause.
    await Promise.all(vms.map((vm, n) => vm.capture(path.join(dir, String(n + 1)), AbortSignal.timeout(120000))));
  } finally {
    await Promise.all(vms.map(vm => vm.terminate()));
    await relay.stop();
  }
}

// A cluster without data, saved on first use.
async function readySnapshot({ dist, nodes, mem, log }) {
  const root = path.join(cache, "cluster"), size = `${nodes}x${mem}-`;
  const name = size + fixtureKey({ dist, nodes, mem, version: 3 }), dir = path.join(root, name);
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(root, "lock"), "a", 0o600);
  let lock;
  try {
    while (!(lock = await lockDisk({ fd, path: root }).catch(error => { if (error.code !== "EBUSY") throw error; }))) await sleep(250);
    if (fs.existsSync(dir)) return dir;
    log("Preparing the cluster for its first use. Later starts take seconds");
    const partial = path.join(root, "partial");
    fs.rmSync(partial, { recursive: true, force: true });
    await saveCluster(partial, { dist, nodes, mem, log });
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

// The dashboard's view of the port forwarding in all VMs.
function combined(forwards, bind) {
  const lookup = name => ({ get: id => forwards.map(forward => forward[name].get(id)).find(Boolean) });
  return { bind, byContainer: lookup("byContainer"), failed: lookup("failed"),
    portProblem: async id => (await Promise.all(forwards.map(forward => forward.portProblem(id)))).find(Boolean) ?? null };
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
export async function startCluster({ dist, bochsDir, nodes, mem, disk: diskDir, diskSize = "20G", shareDir, jit, bind = "127.0.0.1", port = 0,
  openWeb, log = () => {}, warn = log }) {
  if (!/\bcluster:\s*1,/.test(fs.readFileSync(path.join(dist, "tinydock.cfg"), "utf8"))) {
    throw new Error("a cluster needs a newer VM image. Build it with ./build.sh, or use a newer release");
  }
  const files = diskDir ? clusterDisks(diskDir, nodes) : [];
  nodes = files.length || (nodes ?? 2);
  mem ??= diskDir ? 1536 : 3072;
  // A saved VM knows its disk and shared folder, and those change. Boot instead.
  const fresh = !!(diskDir || shareDir);
  const snapshot = fresh ? undefined : await readySnapshot({ dist, nodes, mem, log });
  const disks = [], locks = [], vms = [];
  let relay, proxy, web, local, forwards = [], up = false, closing;

  async function stop() {
    web?.close();
    local?.close();
    proxy?.closeAllConnections();
    proxy?.close();
    await Promise.all(forwards.map(forward => forward.stop().catch(() => {})));
    const problems = [];
    if (fresh && up) {
      await Promise.all(vms.map(async (vm, n) => {
        if (vm.failure) return;
        const timer = new AbortController();
        await Promise.race([guest(vm, "td-shutdown"), sleep(120000, undefined, { signal: timer.signal })
          .then(() => { throw new Error("it took too long"); })]).catch(error => problems.push(`VM ${n + 1} did not shut down cleanly: ${error.message}`));
        timer.abort();
      }));
    }
    await Promise.all(vms.map(vm => vm.terminate()));
    for (const { fd, path: file } of disks) {
      try { fs.fsyncSync(fd); } catch (error) { problems.push(`cannot flush ${file}: ${error.message}`); }
      fs.closeSync(fd);
    }
    for (const lock of locks) lock.close();
    await relay?.stop();
    if (problems.length) throw new Error(problems.join("\n"));
  }
  const close = () => closing ??= stop();

  try {
    for (const file of files) {
      const { virtio } = chooseDiskDriver("virtio", dist, bochsDir);
      const disk = { ...prepareDisk(file, diskSize), virtio };
      disks.push(disk);
      locks.push(await lockDisk(disk));
    }
    relay = await startRelay();
    const search = chooseSearch().list, dns = resolvConf(chooseNameserver().ip, search);
    for (let n = 0; n < nodes; n++) {
      const restoreDir = snapshot && path.join(snapshot, String(n + 1)), disk = disks[n];
      vms.push(fresh ? new VM({ distDir: dist, bochsDir, mem, netUrl: relay.wsUrl, disk: disk ?? null, shareDir: shareDir ?? null, jit,
        cmdline: ["TD_AGENT=1", guestOptions(n, nodes), search.length && `TD_DNS_SEARCH=${search.join(",")}`, shareDir && "TD_SHARE=1",
          disk && `TD_DISK_SIZE=${disk.size}`, disk?.fresh && "TD_DISK_NEW=1"].filter(Boolean).join(" ") })
        : new SnapshotVM({ distDir: dist, manifest: readManifest(restoreDir, runtimeCompatibility(dist)), restoreDir, netUrl: relay.wsUrl, jit }));
      vms[n].on("error", () => {});
    }
    web = await openWeb?.({ vms, mem });
    if (fresh) {
      log(`Booting ${nodes} VMs`);
      await booted(vms);
      up = true;
      for (const [n, vm] of vms.entries()) {
        if (diskDir && vm.info.data !== "disk") throw new Error(`cannot mount ${files[n]}`);
      }
      await join(vms);
    } else {
      await Promise.all(vms.map(async (vm, n) => {
        await vm.start().ready;
        await guest(vm, `tdio reseed && { tdio clock || hwclock -s -u; } || exit 1\n${installDns(dns)}\n(${announce(address(n))}\nexit 1)`);
        await relay.waitForIP(address(n));
      }));
    }
    const members = await Promise.all(vms.map(async (vm, n) => ({ vm, port: await apiPort(relay, n) })));
    forwards = members.map((member, n) => member.forwards = new AutoForward({ relay, vmIp: address(n), upstreamPort: member.port, bind, log, warn }));
    await Promise.all(forwards.map(forward => forward.start()));
    proxy = await startClusterProxy({ nodes: members, host: bind, port, cacheDir: path.join(cache, "layers"), log,
      mapMounts: hostPaths(shareDir, { warn }) });
    if (web) {
      if (!fresh) {
        // The saved state does not say these. Enter brings back the prompt.
        const { json } = await members[0].docker("GET", "/version");
        for (const vm of vms) {
          Object.assign(vm.info, { docker: json?.Version, data: "tmpfs" });
          vm.write(Buffer.from("\r"));
        }
      }
      local = await localPort(bind, proxy.address().port);
      web.setDockerPort(local.port, combined(forwards, bind), proxy);
    }
    // Resolves when a VM or the relay stops by itself.
    const failed = Promise.race([relay.exited.then(() => relay.failure),
      ...vms.map((vm, n) => new Promise(resolve => vm.once("exit", () => resolve(new Error(`VM ${n + 1} stopped: ${vm.failure?.message}`)))))]);
    return { dockerHost: `tcp://${bind}:${proxy.address().port}`, nodes, mem, close, failed };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
