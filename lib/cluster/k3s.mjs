// Kubernetes (k3s) on the VMs of a cluster. Each VM is a node: one privileged
// container on the VM's own network. VM 1 also runs the only server, so there
// is no quorum to lose.
//
// k3s checks passwords with scrypt, which takes seconds on an emulated CPU, for
// every request, and gives up on an answer after 10 s. On a busy computer that
// never ends. So nothing here needs it: the server runs apart from the node on
// VM 1, nodes sign in with a bootstrap token, and savePassword() chooses the
// cost of checking the password of a node.
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hostPortProblem } from "../autoforward.mjs";
import { dockerClient } from "../docker-proxy.mjs";
import { fastPull } from "../fast-pull.mjs";
import { findBackend, startIngress } from "./ingress.mjs";
import { useMirror } from "./mirror.mjs";

const IMAGE = "rancher/k3s", TAG = "v1.37.4-k3s1";
// Part of the key of a saved cluster.
export const K3S_VERSION = `${TAG}-4`;
const address = n => `10.0.2.${15 + n}`, name = n => `k3s-${n + 1}`;
// gateway-api-crd is for traefik, and k3s tries to apply it forever without.
// Where the VMs find the image mirror, at the address of the gateway.
export const MIRROR_PORT = 5000;
const SERVER = "k3s-server";
// Without a node of its own, the server reaches the nodes directly.
const serverOptions = "--disable-agent --egress-selector-mode disabled --disable traefik,servicelb,metrics-server --disable-network-policy --disable-cloud-controller --disable-helm-controller";
const tokenFile = "/var/lib/rancher/k3s/server/tinydock-token";

async function guest(vm, script) {
  const { rc, output } = await vm.run(script);
  if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  return output.trim();
}

// Kubernetes ends itself when a step of its start takes too long, and expects
// to be started again. What it has done until then is saved. up(since) tells
// whether what was started at that time (of the VM) works.
export async function ready(vm, container, where, since, up, seconds, { retries = 5, wait = 2000 } = {}) {
  const end = Date.now() + seconds * 1000;
  for (let ended = 0; ;) {
    const stopped = await guest(vm, `docker inspect -f '{{.State.Running}}' ${container}`) !== "true";
    if (!stopped && await up(since)) return;
    if (stopped && ended++ < retries && Date.now() < end) {
      since = parseInt(await guest(vm, `date +%s; docker start ${container} >/dev/null`));
    } else if (stopped || Date.now() > end) {
      throw Object.assign(new Error(`Kubernetes on ${where} ${stopped ? `stopped ${ended} times while starting` : `was not ready after ${seconds} s`}. Try again when the computer is less busy`),
        { log: await guest(vm, `docker logs --tail 40 ${container} 2>&1`).catch(() => "") });
    }
    await sleep(wait);
  }
}

// A node that cannot connect within 10 s closes all its connections and starts
// over, which keeps a busy server busy. So nodes join while it has time.
async function settled(vm, seconds) {
  const end = Date.now() + seconds * 1000;
  for (let quiet = 0; quiet < 2 && Date.now() < end;) {
    const [a, b] = (await guest(vm, "head -1 /proc/stat; sleep 3; head -1 /proc/stat")).split("\n").map(line => line.trim().split(/\s+/).slice(1, 9).map(Number));
    const ticks = b.map((value, i) => value - a[i]), all = ticks.reduce((sum, value) => sum + value, 0);
    quiet = (ticks[3] + ticks[4]) / all > 0.5 ? quiet + 1 : 0;
  }
}

async function start(vm, container, where, options, command, up, seconds) {
  const since = await guest(vm, `[ -s /etc/machine-id ] || head -c16 /dev/urandom | od -An -tx1 | tr -d ' \\n' > /etc/machine-id
date +%s
docker start ${container} >/dev/null 2>&1 || {
  docker rm -f ${container} >/dev/null 2>&1
  docker run -d --name ${container} --network host --tmpfs /run --tmpfs /var/run -v /etc/machine-id:/etc/machine-id:ro \\
    ${options} ${IMAGE}:${TAG} ${command} >/dev/null; }`);
  await ready(vm, container, where, parseInt(since), up, seconds);
}

// Kubernetes can also end itself later, when the computer is too busy for its
// deadlines. From then on Docker starts it again, unless someone stopped it.
export async function keepRunning(docker, n) {
  await Promise.all([...(n ? [] : [SERVER]), name(n)].map(async container => {
    const { status, json } = await docker("POST", `/containers/${container}/update`, { RestartPolicy: { Name: "unless-stopped" } });
    if (status !== 200) throw new Error(`${container} on VM ${n + 1} would not start again after a failure: ${json?.message ?? status}`);
  }));
}

// Someone can have stopped them before the cluster went to sleep.
export async function startStopped(docker, n) {
  for (const container of [...(n ? [] : [SERVER]), name(n)]) await docker("POST", `/containers/${container}/start`);
}

// A crash can leave zeros or half a line in the log of a container. Docker reads no
// further than that, so what ready() waits for would never come. Such a container
// is made again: all that it has to keep is in volumes.
export const dropBrokenLogs = containers => `for c in ${containers}; do
  log=$(docker inspect -f '{{.LogPath}}' $c 2>/dev/null) && [ -f "$log" ] && tr '\\000' x < "$log" | grep -q '.{"log":"' && docker rm -f $c >/dev/null
done; true`;

export async function prepareVM(relay, vm, n) {
  // After a crash, Docker has started them on its own: too early, and all at once.
  const containers = `${n ? "" : `${SERVER} `}${name(n)}`;
  await vm.run(`docker update --restart no ${containers} >/dev/null 2>&1; docker stop ${containers} >/dev/null 2>&1; ${dropBrokenLogs(containers)}`);
  if ((await vm.run(`docker image inspect ${IMAGE}:${TAG} >/dev/null 2>&1`)).rc === 0) return;
  const { id, host_port } = await relay.forwardLocal(address(n), 2375);
  try {
    await fastPull({ fromImage: IMAGE, tag: TAG, vm, docker: dockerClient(host_port), emit() {}, signal: AbortSignal.timeout(600000),
      cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers") });
  } finally { await relay.unforward(id); }
}

// kubectl for a shell in VM 1. It is part of the server's image. Run outside of the
// container, it sees the files of the VM.
const KUBECTL = `#!/bin/sh
pid=$(docker inspect -f '{{.State.Pid}}' ${SERVER} 2>/dev/null)
[ "\${pid:-0}" != 0 ] || { echo "kubectl: the Kubernetes server does not run" >&2; exit 1; }
export KUBECONFIG="\${KUBECONFIG:-/proc/$pid/root/etc/rancher/k3s/k3s.yaml}"
exec /proc/$pid/root/bin/kubectl "$@"`;

export async function startServer(vm) {
  await guest(vm, `mkdir -p /usr/local/bin && cat > /usr/local/bin/kubectl <<'TINYDOCK' && chmod 755 /usr/local/bin/kubectl || exit 1
${KUBECTL}
TINYDOCK
    docker volume create k3s-server >/dev/null && mkdir -p /var/lib/docker/volumes/k3s-server/_data/server/manifests &&
    touch /var/lib/docker/volumes/k3s-server/_data/server/manifests/gateway-api-crd.yaml.skip`);
  await start(vm, SERVER, "VM 1", "-v k3s-server:/var/lib/rancher/k3s", `server ${serverOptions} --node-ip ${address(0)}`,
    // Reading the log costs the VM's one core much less than kubectl does.
    async since => (await vm.run(`docker logs --since ${since} ${SERVER} 2>&1 | grep -q 'k3s is up and running'`)).rc === 0, 900);
  await guest(vm, `docker exec ${SERVER} sh -c '[ -s ${tokenFile} ] || k3s token create --ttl 0 > ${tokenFile}'`);
}

// The hash in k3s' own format, which includes the cost. The password is 128
// random bits, so a high cost would protect nothing.
export function hashPassword(password, salt = crypto.randomBytes(8)) {
  const [n, r, p] = [1, 8, 1];
  return `$1:${salt.toString("hex")}:${n}:${r}:${p}:${crypto.scryptSync(password, salt, 64, { N: 2 ** n, r, p }).toString("base64").replace(/=+$/, "")}`;
}

// A VM without a password is new, or it came back empty.
async function savePassword(kube, vm, n) {
  const file = "/var/lib/docker/volumes/k3s-password/_data/password", url = "/api/v1/namespaces/kube-system/secrets";
  if ((await vm.run(`[ -s ${file} ]`)).rc === 0) return;
  const password = crypto.randomBytes(16).toString("hex"), secret = `vm${n + 1}.node-password.k3s`;
  await kube.api("DELETE", `${url}/${secret}`);
  await kube.api("POST", url, { apiVersion: "v1", kind: "Secret", metadata: { name: secret }, type: "k3s.cattle.io/node-password",
    immutable: true, stringData: { hash: hashPassword(password) } });
  await guest(vm, `docker volume create k3s-password >/dev/null && umask 077 && echo ${password} > ${file}`);
}

export async function startNode(kube, manager, vm, n) {
  await savePassword(kube, vm, n);
  const volume = "/var/lib/docker/volumes/k3s/_data";
  await guest(vm, `docker volume create k3s >/dev/null && mkdir -p /.td && ${useMirror(n, MIRROR_PORT, `${volume}/tinydock`, "/var/lib/rancher/k3s/tinydock", `${volume}/agent/etc/containerd/config-v3.toml.d`)}`);
  // Up to v0.13.0 it had no shared folder.
  await guest(vm, `docker inspect -f '{{.HostConfig.Binds}}' ${name(n)} 2>/dev/null | grep -q /mnt/host || docker rm -f ${name(n)} >/dev/null 2>&1 || true`);
  // A folder that is mounted later appears in the node as well (rslave below).
  await guest(vm, "mkdir -p /mnt/host && mount --make-rshared /");
  await settled(manager, 180);
  const token = await guest(manager, `docker exec ${SERVER} cat ${tokenFile}`);
  await start(vm, name(n), `VM ${n + 1}`, `--privileged -v /.fscmd:/.fscmd -v /.td:/.td -v /usr/local/bin/tdio:/usr/local/bin/tdio:ro -v k3s:/var/lib/rancher/k3s -v k3s-password:/etc/rancher/node -v /mnt/host:/mnt/host:rslave -e K3S_TOKEN=${token} -e K3S_URL=https://${address(0)}:6443`,
    // The server on VM 1 has the usual port 6444.
    `agent --lb-server-port 6445 --node-name vm${n + 1} --node-ip ${address(n)}`, since => kube.isReady(n, since), 300);
}

// "Step 2 of 7: ...", for what takes minutes.
export function steps(total, log) {
  let step = 0;
  return message => log(`Step ${++step} of ${total}: ${message}`);
}
// How often startKubernetes calls log.
export const kubernetesSteps = nodes => nodes + 2;

// The end of what crictl says: msg="pulling image: ... desc = failed to ...: not found"
const pullProblem = output => output.trim().split("\n").at(-1).split(": ").slice(-2).join(": ").replace(/"$/, "");

// Images for the containers of pods, on all nodes. They come through the mirror on this
// computer, so the clock of the VMs does not matter.
export async function pullForPods(members, images) {
  const wrong = images.find(image => !/^[a-z0-9][\w.:@/-]*$/i.test(image));
  if (wrong !== undefined) throw new Error(`${JSON.stringify(wrong)} is not the name of an image`);
  await Promise.all(members.map(async ({ number, vm }) => {
    for (const image of images) {
      const { rc, output } = await vm.run(`docker exec ${name(number - 1)} crictl pull ${image} 2>&1`);
      if (rc !== 0) throw new Error(`VM ${number} cannot get ${image}: ${pullProblem(output)}`);
    }
  }));
}

// The whole cluster, on VMs that run Docker.
export async function startKubernetes(vms, relay, log = () => {}) {
  await Promise.all(vms.map((vm, n) => prepareVM(relay, vm, n)));
  log("Starting the Kubernetes server on VM 1. The first start of Kubernetes takes 3 to 10 minutes, later ones take seconds");
  await startServer(vms[0]);
  await startNodes(vms, relay, log);
}

export async function startNodes(vms, relay, log = () => {}) {
  const kube = new Kubernetes({ relay });
  const rule = await kube.open(vms[0], 0);
  try {
    for (const [n, vm] of vms.entries()) {
      log(`Starting the Kubernetes node on VM ${n + 1}`);
      await startNode(kube, vms[0], vm, n);
    }
    await kube.api("PATCH", "/api/v1/nodes/vm1", { metadata: { labels: { "node-role.kubernetes.io/control-plane": "true" } } }, "application/merge-patch+json");
    // What is done now need not be done after every restore of a saved cluster.
    log("Waiting for the DNS server and the storage of Kubernetes");
    for (const end = Date.now() + 240000; Date.now() < end; await sleep(3000)) {
      const ready = await Promise.all(["coredns", "local-path-provisioner"].map(name =>
        kube.api("GET", `/apis/apps/v1/namespaces/kube-system/deployments/${name}`).then(app => app.status.readyReplicas, () => 0)));
      if (ready.every(Boolean)) break;
    }
    await Promise.all(vms.map(vm => settled(vm, 60)));
  } finally {
    await relay.unforward(rule.id);
  }
}

const field = (config, key) => new RegExp(`${key}: (\\S+)`).exec(config)?.[1];

const WORKLOADS = { Deployment: "deployments", StatefulSet: "statefulsets", DaemonSet: "daemonsets" };

// kubectl on this computer, and the ports of services.
export class Kubernetes {
  // host: the address for the ports of services. Clusters that run at the same
  // time need different ones, as copies of a cluster use the same ports.
  constructor({ relay, host = "127.0.0.1", log = () => {}, warn = log }) {
    Object.assign(this, { relay, host, log, warn, rules: new Map(), taken: new Set(), streams: new Set(), services: new Map(), ingresses: new Map(), companions: new Map(), nodes: new Map(), pods: new Map(), workloads: new Map(), retry: new AbortController() });
  }

  async open(vm, port) {
    const config = this.config = await guest(vm, `docker exec ${SERVER} cat /etc/rancher/k3s/k3s.yaml`);
    this.tls = Object.fromEntries([["ca", "certificate-authority-data"], ["cert", "client-certificate-data"], ["key", "client-key-data"]]
      .map(([key, from]) => [key, Buffer.from(field(config, from), "base64")]));
    const forward = port => this.relay.api("POST", "/api/rules", [{ type: "port", vm: address(0), port: 6443, protocols: ["tcp"], host_port: port, bind_address: "127.0.0.1" }]);
    // Another cluster may have the port, also one that starts right now.
    const [rule] = await forward(port).catch(error => { if (!port) throw error; return forward(0); });
    this.port = rule.host_port;
    return rule;
  }

  // file: where kubectl's settings go. ingressPort: for HTTP by host name.
  async connect(vm, file, ingressPort = 8080) {
    await this.open(vm, 6443);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, this.config.replace("https://127.0.0.1:6443", `https://127.0.0.1:${this.port}`).replace(/\bdefault\b/g, "tinydock") + "\n", { mode: 0o600 });
    this.file = file;
    this.ingress = await startIngress({ port: ingressPort, upstream: this.host, lookup: (host, url) => this.lookup(host, url) });
    this.ingressPort = this.ingress.address().port;
    this.watch();
  }

  // Who is who, for tinydock why
  names() {
    const name = ({ namespace, name }) => namespace === "default" ? name : `${namespace}/${name}`;
    return {
      pods: [...this.pods.values()].map(({ metadata, spec, status }) => ({ name: name(metadata), uid: metadata.uid, vm: Number(/^vm(\d+)$/.exec(spec.nodeName ?? "")?.[1]) || undefined, phase: status?.phase, ip: spec.hostNetwork ? undefined : status?.podIP })),
      services: [...this.services.values()].map(({ metadata, spec }) => ({ name: name(metadata), ip: spec.clusterIP })).filter(({ ip }) => ip && ip !== "None"),
    };
  }

  watch() {
    this.follow("/api/v1/services", { set: item => this.setService(item), remove: async ({ metadata }) => {
      this.services.delete(`${metadata.namespace}/${metadata.name}`);
      this.companions.delete(`${metadata.namespace}/${metadata.name}`);
      await this.publish(metadata.uid, []);
    } });
    const lists = [["/api/v1/nodes", this.nodes], ["/api/v1/pods", this.pods], ...Object.entries(WORKLOADS).map(([kind, plural]) => [`/apis/apps/v1/${plural}`, this.workloads, kind])];
    for (const [url, map, kind] of lists) {
      // Items of a list do not name their kind.
      this.follow(url, { set: item => map.set(item.metadata.uid, { ...item, kind }), remove: ({ metadata }) => map.delete(metadata.uid) });
    }
    this.follow("/apis/networking.k8s.io/v1/ingresses", { set: item => this.setIngress(item), remove: ({ metadata }) => this.ingresses.delete(metadata.uid) });
  }

  request(method, url, body, type = "application/json") {
    return new Promise((resolve, reject) => {
      const req = https.request({ host: "127.0.0.1", port: this.port, method, path: url, ...this.tls,
        headers: body ? { "Content-Type": type } : {} }, resolve);
      req.on("error", reject).end(body && JSON.stringify(body));
    });
  }

  async api(method, url, body, type) {
    const res = await this.request(method, url, body, type);
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    if (res.statusCode === 404 && method === "DELETE") return;
    if (res.statusCode >= 300) throw new Error(`Kubernetes: ${JSON.parse(text).message ?? text}`);
    return JSON.parse(text);
  }

  // Calls set(object) and remove(object) for what exists now and later changes.
  async follow(url, { set, remove }) {
    const known = new Map();
    while (!this.stopped) {
      try {
        const { items, metadata } = await this.api("GET", url);
        const present = new Set(items.map(item => item.metadata.uid));
        for (const [uid, item] of known) if (!present.has(uid)) { known.delete(uid); await remove(item); }
        for (const item of items) { known.set(item.metadata.uid, item); await set(item); }
        const res = await this.request("GET", `${url}?watch=1&timeoutSeconds=300&resourceVersion=${metadata.resourceVersion}`);
        this.streams.add(res);
        res.on("close", () => this.streams.delete(res));
        let rest = "";
        for await (const chunk of res.setEncoding("utf8")) {
          const lines = (rest + chunk).split("\n");
          rest = lines.pop();
          for (const line of lines) {
            const { type, object } = JSON.parse(line);
            if (type === "ERROR") throw new Error(object.message);
            if (type === "BOOKMARK") continue;
            if (type === "DELETED") { known.delete(object.metadata.uid); await remove(object); }
            else { known.set(object.metadata.uid, object); await set(object); }
          }
        }
      } catch (error) {
        if (!this.stopped) await this.answers();
      }
    }
  }

  // Resolves when the server works again. For all lists together, and not too often: every
  // new connection costs a server that is just starting a good part of its one core.
  answers() {
    const pause = ms => sleep(ms, undefined, { ref: false, signal: this.retry.signal }).catch(() => {});
    return this.waiting ??= (async () => {
      const end = Date.now() + 120000;
      for (let wait = 3000; !this.stopped; wait = Math.min(wait * 1.5, 10000)) {
        await pause(wait);
        if (this.stopped || Date.now() > end) return;
        const status = await this.request("GET", "/readyz").then(res => { res.resume(); return res.statusCode; }, () => 0);
        if (status === 200) return;
      }
    })().finally(() => { this.waiting = undefined; });
  }

  // A published port of a service is on 127.0.0.1 too: the node port, and for
  // the type LoadBalancer also the service's own port.
  async setService(item) {
    const { metadata, spec, status } = item;
    this.services.set(`${metadata.namespace}/${metadata.name}`, item);
    const balanced = spec.type === "LoadBalancer";
    const ports = balanced || spec.type === "NodePort" ? (spec.ports ?? []).flatMap(({ port, nodePort, protocol = "TCP" }) => nodePort && protocol !== "SCTP"
      ? [nodePort, ...(balanced ? [port] : [])].map(host => ({ host, nodePort, proto: protocol.toLowerCase() })) : []) : [];
    await this.publish(metadata.uid, ports, metadata.name);
    // ipMode Proxy: the nodes must not take this address for their own.
    if (balanced && !status?.loadBalancer?.ingress?.length) {
      await this.api("PATCH", `/api/v1/namespaces/${metadata.namespace}/services/${metadata.name}/status`,
        { status: { loadBalancer: { ingress: [{ ip: this.host, ipMode: "Proxy" }] } } }, "application/merge-patch+json");
    }
    await this.route();
  }

  async setIngress(item) {
    const { metadata, spec, status } = item, type = spec.ingressClassName ?? metadata.annotations?.["kubernetes.io/ingress.class"];
    // Another class belongs to a controller that runs in the cluster.
    if (type && !["tinydock", "traefik"].includes(type)) return this.ingresses.delete(metadata.uid);
    this.ingresses.set(metadata.uid, item);
    if (status?.loadBalancer?.ingress?.[0]?.hostname !== "localhost") {
      await this.api("PATCH", `/apis/networking.k8s.io/v1/namespaces/${metadata.namespace}/ingresses/${metadata.name}/status`,
        { status: { loadBalancer: { ingress: [{ hostname: "localhost" }] } } }, "application/merge-patch+json");
    }
    await this.route();
  }

  // Services of an ingress are often only inside the cluster. A second service
  // with a node port and the same pods makes them reachable from here.
  // Kubernetes removes it together with the first.
  async route() {
    for (const { metadata: { namespace }, spec } of this.ingresses.values()) {
      const backends = [spec.defaultBackend, ...(spec.rules ?? []).flatMap(rule => rule.http?.paths.map(({ backend }) => backend) ?? [])];
      for (const wanted of new Set(backends.map(backend => backend?.service?.name).filter(Boolean))) {
        const item = this.services.get(`${namespace}/${wanted}`);
        if (!item?.spec.selector || (item.spec.ports ?? []).every(({ nodePort }) => nodePort)) continue;
        const name = `td-${wanted}`.slice(0, 63).replace(/-+$/, ""), ports = item.spec.ports.map(({ name, port, targetPort, protocol }) => ({ name, port, targetPort, protocol }));
        const state = JSON.stringify([item.metadata.uid, item.spec.selector, ports]);
        if (this.companions.get(`${namespace}/${name}`) === state) continue;
        await this.api("PATCH", `/api/v1/namespaces/${namespace}/services/${name}?fieldManager=tinydock&force=true`, {
          apiVersion: "v1", kind: "Service", metadata: { name, labels: { "app.kubernetes.io/managed-by": "tinydock" },
            ownerReferences: [{ apiVersion: "v1", kind: "Service", name: wanted, uid: item.metadata.uid }] },
          spec: { type: "NodePort", selector: item.spec.selector, ports } }, "application/apply-patch+yaml");
        this.companions.set(`${namespace}/${name}`, state);
      }
    }
  }

  lookup(host, url) {
    const backend = findBackend(this.ingresses.values(), host, url);
    if (!backend) return;
    const { namespace, name, port } = backend;
    for (const service of [`${namespace}/${name}`, `${namespace}/${`td-${name}`.slice(0, 63).replace(/-+$/, "")}`]) {
      const item = this.services.get(service), found = item?.spec.ports?.find(entry => port?.name ? entry.name === port.name : entry.port === port?.number);
      if (!found?.nodePort) continue;
      // Something else has the port, perhaps another cluster. Do not ask that.
      if (this.taken.has(`${item.metadata.uid} ${found.nodePort}`)) return { error: `port ${found.nodePort}, which service ${name} needs on this computer, is in use` };
      return { port: found.nodePort };
    }
    return { error: `service ${name} of this ingress does not exist or is not ready` };
  }

  async publish(uid, ports, service) {
    const old = this.rules.get(uid) ?? new Map(), key = ({ host, nodePort, proto }) => `${host} ${nodePort}/${proto}`;
    const wanted = new Set(ports.map(key));
    for (const [text, id] of old) if (!wanted.has(text)) {
      if (id) await this.relay.unforward(id);
      old.delete(text);
    }
    for (const port of ports) {
      if (old.has(key(port))) continue;
      const problem = await hostPortProblem(port.host, port.proto, this.host);
      const [rule] = problem ? [] : await this.relay.api("POST", "/api/rules", [{ type: "port", vm: address(0), port: port.nodePort, protocols: [port.proto], host_port: port.host, bind_address: this.host }]);
      old.set(key(port), rule?.id);
      if (port.host === port.nodePort) this.taken[problem ? "add" : "delete"](`${uid} ${port.nodePort}`);
      if (problem) this.warn(`service ${service} is not on port ${port.host} of this computer: ${problem === "EADDRINUSE" ? "the port is in use" : problem === "EACCES" ? "ports below 1024 need administrator rights" : problem}`);
      else this.log(`forward ${this.host}:${port.host}/${port.proto} -> service ${service}`);
    }
    if (ports.length) this.rules.set(uid, old); else this.rules.delete(uid);
  }

  // For the dashboard.
  summary() {
    const vm = node => Number(/^vm(\d)$/.exec(node)?.[1]) || undefined;
    const byName = (a, b) => a.system - b.system || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name);
    const system = namespace => namespace.startsWith("kube-");
    const pods = [...this.pods.values()].map(({ metadata, spec, status }) => {
      const states = status.containerStatuses ?? [], stuck = states.map(({ state }) => state?.waiting?.reason ?? (state?.terminated?.exitCode ? state.terminated.reason : undefined)).find(Boolean);
      return { namespace: metadata.namespace, name: metadata.name, system: system(metadata.namespace), vm: vm(spec.nodeName), image: spec.containers.map(({ image }) => image).join(", "),
        status: metadata.deletionTimestamp ? "Terminating" : stuck ?? status.reason ?? status.phase, ready: states.filter(item => item.ready).length, containers: spec.containers.length,
        running: states.some(({ state }) => state?.running), restarts: states.reduce((sum, { restartCount }) => sum + restartCount, 0), created: Date.parse(metadata.creationTimestamp) / 1000 };
    }).sort(byName);
    const workloads = [...this.workloads.values()].map(({ kind, metadata, spec, status }) => {
      const daemon = kind === "DaemonSet", wanted = daemon ? status.desiredNumberScheduled ?? 0 : spec.replicas ?? 1;
      const failure = status.conditions?.find(({ type, status, reason }) => type === "ReplicaFailure" && status === "True" || reason === "ProgressDeadlineExceeded");
      return { kind, namespace: metadata.namespace, name: metadata.name, system: system(metadata.namespace), wanted, ready: (daemon ? status.numberReady : status.readyReplicas) ?? 0,
        updated: (daemon ? status.updatedNumberScheduled : status.updatedReplicas) ?? 0, current: status.observedGeneration >= metadata.generation, failure: failure?.message,
        image: spec.template.spec.containers.map(({ image }) => image).join(", "), created: Date.parse(metadata.creationTimestamp) / 1000 };
    }).sort(byName);
    const services = [...this.services.values()].filter(({ metadata }) => metadata.labels?.["app.kubernetes.io/managed-by"] !== "tinydock").map(({ metadata, spec }) => ({
      kind: "Service", namespace: metadata.namespace, name: metadata.name, system: system(metadata.namespace) || metadata.name === "kubernetes", type: spec.type,
      links: (spec.type === "LoadBalancer" ? spec.ports.filter(({ nodePort }) => nodePort).map(({ port, protocol }) => [port, protocol]) : spec.ports?.filter(({ nodePort }) => nodePort).map(({ nodePort, protocol }) => [nodePort, protocol]) ?? [])
        .map(([port, protocol]) => ({ label: `${this.host}:${port}`, href: protocol === "UDP" ? undefined : `http://${this.host}:${port}/` })),
      detail: (spec.ports ?? []).map(({ port, protocol }) => `${port}/${(protocol ?? "TCP").toLowerCase()}`).join(", ") })).sort(byName);
    const ingresses = [...this.ingresses.values()].map(({ metadata, spec }) => ({ kind: "Ingress", namespace: metadata.namespace, name: metadata.name, system: false, type: "Ingress",
      links: (spec.rules ?? []).flatMap(({ host = "localhost", http }) => (http?.paths ?? []).map(({ path = "/" }) => ({ label: `${host}:${this.ingressPort}${path}`,
        href: host.includes("*") ? undefined : `http://${host}:${this.ingressPort}${path}` }))),
      detail: [...new Set((spec.rules ?? []).flatMap(({ http }) => (http?.paths ?? []).map(({ backend }) => backend.service?.name)))].filter(Boolean).join(", ") })).sort(byName);
    return { version: [...this.nodes.values()][0]?.status.nodeInfo?.kubeletVersion, pods, workloads, services: [...ingresses, ...services],
      nodes: [...this.nodes.values()].map(({ metadata, status }) => ({ vm: vm(metadata.name), ready: status.conditions?.some(({ type, status }) => type === "Ready" && status === "True") ?? false })) };
  }

  // The dashboard's buttons. id: KIND/NAMESPACE/NAME
  async workloadAction({ action, id, replicas }) {
    const [, kind, namespace, name] = /^(\w+)\/([a-z0-9-]+)\/([a-z0-9.-]+)$/.exec(id) ?? [];
    if (!Object.hasOwn(WORKLOADS, kind ?? "")) throw new Error("Unknown workload");
    const url = `/apis/apps/v1/namespaces/${namespace}/${WORKLOADS[kind]}/${name}`;
    if (action === "scale" && kind !== "DaemonSet" && Number.isInteger(replicas) && replicas >= 0 && replicas <= 100) {
      await this.api("PATCH", `${url}/scale`, { spec: { replicas } }, "application/merge-patch+json");
      return `${name} now has ${replicas} pod${replicas === 1 ? "" : "s"} as its goal`;
    }
    if (action === "restart") {
      // The same as kubectl rollout restart.
      await this.api("PATCH", url, { spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": new Date().toISOString() } } } } }, "application/merge-patch+json");
      return `${name} gets new pods`;
    }
    throw new Error("Unknown workload action");
  }

  schedule(n, on) {
    return this.api("PATCH", `/api/v1/nodes/vm${n + 1}`, { spec: { unschedulable: on ? null : true } }, "application/merge-patch+json");
  }

  // Kubernetes starts the pods again on other nodes. Those of a daemon set
  // belong to this node.
  async drain(n) {
    await this.schedule(n, false);
    const { items } = await this.api("GET", `/api/v1/pods?fieldSelector=spec.nodeName%3Dvm${n + 1}`);
    const pods = items.filter(({ metadata }) => !metadata.ownerReferences?.some(({ kind }) => kind === "DaemonSet"));
    await Promise.all(pods.map(({ metadata }) => this.api("DELETE", `/api/v1/namespaces/${metadata.namespace}/pods/${metadata.name}`)));
    for (let i = 0; i < 20 && pods.length; i++) {
      const left = await this.api("GET", `/api/v1/pods?fieldSelector=spec.nodeName%3Dvm${n + 1}`);
      const uids = new Set(left.items.map(({ metadata }) => metadata.uid));
      if (!pods.some(({ metadata }) => uids.has(metadata.uid))) break;
      await sleep(2000);
    }
  }

  // The VM comes back empty, as a new node.
  forget(n) {
    return this.api("DELETE", `/api/v1/nodes/vm${n + 1}`);
  }

  // A node that vanished counts as ready for some time, but it no longer
  // renews its lease. since: in seconds, on the clock of the VMs.
  async isReady(n, since) {
    const node = await this.api("GET", `/api/v1/nodes/vm${n + 1}`).catch(() => null);
    if (!node?.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True")) return false;
    if (!since) return true;
    const lease = await this.api("GET", `/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases/vm${n + 1}`).catch(() => null);
    return Date.parse(lease?.spec.renewTime) / 1000 > since;
  }

  async nodeReady(n, since, seconds = 120) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(2000)) if (await this.isReady(n, since)) return;
    throw new Error(`Node vm${n + 1} did not get ready`);
  }

  // The cluster went back to a checkpoint: read again what there is.
  refresh() {
    for (const stream of this.streams) stream.destroy();
    // Then end the waits before the next try, also of those that end only now.
    setTimeout(() => { this.retry.abort(); this.retry = new AbortController(); }, 50).unref();
  }

  stop() {
    this.stopped = true;
    for (const stream of this.streams) stream.destroy();
    this.ingress?.closeAllConnections();
    this.ingress?.close();
    if (this.file) fs.rmSync(this.file, { force: true });
  }
}
