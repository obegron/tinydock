// Several VMs that act as one Docker. saveCluster joins them in a swarm and
// saves them; restoreCluster starts them again on a shared relay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutoForward } from "../autoforward.mjs";
import { chooseNameserver, chooseSearch } from "../host-dns.mjs";
import { Relay } from "../relay.mjs";
import { compatibility, readManifest, runtimeCompatibility } from "../snapshot/format.mjs";
import { closeRelayConnections, resolvConf } from "../snapshot/network.mjs";
import { SnapshotVM } from "../snapshot/runtime.mjs";
import { startClusterProxy } from "./proxy.mjs";

const cacheDir = path.join(os.homedir(), ".cache", "tinydock", "layers");

// Swarm certificates last 90 days, and nodes check them when they reconnect.
// That is too short for a snapshot. swarm init --cert-expiry does not change
// the first node's own certificate, so issue them again before others join.
const certificates = "docker swarm ca --rotate --quiet --cert-expiry 87600h";

function startRelay() {
  const { ip } = chooseNameserver();
  return new Relay({ env: { DNS_SERVER_IP: ip, ENABLE_VM_TO_VM: "true", MAX_CONNECTIONS_PER_IP: "64" } }).start();
}

async function guest(vm, script) {
  const { rc, output } = await vm.run(script);
  if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output}`);
  return output.trim();
}

const apiPort = async (relay, ip) => (await relay.forwardLocal(ip, 2375)).host_port;

export async function saveCluster(dir, { dist, nodes = 2, mem = 1536, pull = [], prepare, log = () => {} }) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const relay = await startRelay();
  const vms = Array.from({ length: nodes }, () => new SnapshotVM({ distDir: dist, netUrl: relay.wsUrl,
    manifest: { ...compatibility(dist), docker: true, mem } }));
  let proxy;
  try {
    await Promise.all(vms.map(vm => vm.start().ready));
    log("Booted");
    const ips = await Promise.all(vms.map((vm, n) => guest(vm, `
      hostname node${n + 1}
      # Docker picks published ports from this range, and all VMs share this computer's ports.
      echo "${20000 + Math.floor(10000 / nodes) * n} ${19999 + Math.floor(10000 / nodes) * (n + 1)}" > /proc/sys/net/ipv4/ip_local_port_range
      killall udhcpc; ip link set eth0 down; ip addr flush dev eth0
      ip link set eth0 address 02:00:00:00:77:${(n + 1).toString(16).padStart(2, "0")}; ip link set eth0 up
      udhcpc -i eth0 -t 20 -T 1 -A 1 -b -S -s /usr/share/udhcpc/default.script -x hostname:node${n + 1} >/var/log/udhcpc.log 2>&1
      i=0; until docker info >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 90 ] || exit 1; sleep 1; done
      ip -4 -o addr show eth0 | awk '{ sub("/.*", "", $4); print $4 }'`)));
    if (nodes > 1) {
      await guest(vms[0], `docker swarm init --advertise-addr ${ips[0]} >/dev/null && ${certificates}`);
      const token = await guest(vms[0], "docker swarm join-token -q worker");
      await Promise.all(vms.slice(1).map((vm, i) =>
        guest(vm, `docker swarm join --token ${token} --advertise-addr ${ips[i + 1]} ${ips[0]}:2377`)));
      log("Joined");
    }
    const members = await Promise.all(vms.map(async (vm, i) => ({ vm, port: await apiPort(relay, ips[i]) })));
    proxy = await startClusterProxy({ nodes: members, cacheDir, log });
    const dockerHost = `tcp://127.0.0.1:${proxy.address().port}`;
    for (const image of pull) {
      const response = await fetch(`${dockerHost.replace("tcp", "http")}/images/create?fromImage=${encodeURIComponent(image)}`, { method: "POST" });
      const failure = (await response.text()).split("\n").find(line => line.includes('"error"'));
      if (failure) throw new Error(`Cannot pull ${image}: ${failure}`);
      log(`Pulled ${image}`);
    }
    await prepare?.({ dockerHost });
    proxy.closeAllConnections();
    proxy.close();
    await Promise.all(vms.map(vm => closeRelayConnections(vm, 700)));
    // A saved VM never runs on, so the others only see a pause.
    await Promise.all(vms.map((vm, i) => {
      vm.info.ip = ips[i];
      return vm.capture(path.join(path.resolve(dir), String(i + 1)), AbortSignal.timeout(120000));
    }));
    log("Saved");
  } finally {
    proxy?.close();
    await Promise.all(vms.map(vm => vm.terminate()));
    await relay.stop();
  }
}

export async function restoreCluster(dir, { dist, port, bind = "127.0.0.1", log = () => {} }) {
  const version = runtimeCompatibility(dist), dns = resolvConf(chooseNameserver().ip, chooseSearch().list);
  const dirs = fs.readdirSync(dir).filter(name => /^\d+$/.test(name)).sort((a, b) => a - b).map(name => path.join(path.resolve(dir), name));
  const relay = await startRelay();
  const vms = dirs.map(restoreDir => new SnapshotVM({ distDir: dist, manifest: readManifest(restoreDir, version), restoreDir, netUrl: relay.wsUrl }));
  let forwards = [], proxy;
  async function close() {
    proxy?.closeAllConnections();
    proxy?.close();
    await Promise.all(forwards.map(forward => forward.stop().catch(() => {})));
    await Promise.all(vms.map(vm => vm.terminate()));
    await relay.stop();
  }
  try {
    const nodes = await Promise.all(vms.map(async vm => {
      await vm.start().ready;
      const { ip } = vm.opts.manifest;
      await guest(vm, `tdio reseed && tdio clock && printf '%s' '${dns}' > /etc/resolv.conf && arping -q -f -I eth0 -s ${ip} -c 3 -w 3 10.0.2.2`);
      await relay.waitForIP(ip);
      return { vm, ip, port: await apiPort(relay, ip) };
    }));
    forwards = nodes.map(node => new AutoForward({ relay, vmIp: node.ip, upstreamPort: node.port, bind, log }));
    await Promise.all(forwards.map(forward => forward.start()));
    proxy = await startClusterProxy({ nodes, host: bind, port, cacheDir, log });
    log("Ready");
    return { dockerHost: `tcp://${bind}:${proxy.address().port}`, vms, close };
  } catch (error) {
    await close();
    throw error;
  }
}
