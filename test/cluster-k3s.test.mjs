import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { clusterType } from "../lib/cluster/cluster.mjs";
import { findBackend, startIngress } from "../lib/cluster/ingress.mjs";
import { hashPassword, dropBrokenLogs, keepRunning, Kubernetes, prepareVM, pullForPods, ready, steps } from "../lib/cluster/k3s.mjs";

const to = (name, number = 80) => ({ service: { name, port: { number } } });
const ingress = (namespace, rules, defaultBackend) => ({ metadata: { namespace, name: "web", uid: namespace }, spec: { defaultBackend, rules: rules.map(([host, ...paths]) =>
  ({ host, http: { paths: paths.map(([path, name, pathType = "Prefix"]) => ({ path, pathType, backend: to(name) })) } })) } });

test("an ingress chooses the service by host and path", () => {
  const list = [ingress("a", [["app.localhost", ["/", "web"], ["/api", "api"], ["/api", "exact", "Exact"]], ["*.example.test", ["/", "any"]]]),
    ingress("b", [[undefined, ["/shared", "shared"]]], to("fallback"))];
  const find = (host, url) => findBackend(list, host, url)?.name;
  assert.equal(find("app.localhost:8080", "/"), "web");
  assert.equal(find("APP.localhost", "/api/users?x=/"), "api");
  assert.equal(find("app.localhost", "/api"), "exact");
  assert.equal(find("app.localhost", "/apis"), "web");
  assert.equal(find("one.example.test", "/x"), "any");
  assert.equal(find("example.test", "/x"), "fallback");
  assert.equal(find("two.one.example.test", "/x"), "fallback");
  assert.equal(find("other", "/shared"), "shared");
  assert.equal(findBackend(list, "other", "/shared").namespace, "b");
  assert.equal(findBackend([list[0]], "other", "/"), undefined);
});

test("the ingress passes requests on with their host name, and WebSockets", async t => {
  const connections = new Set();
  const app = http.createServer((req, res) => {
    connections.add(req.socket);
    let body = "";
    req.on("data", data => { body += data; }).on("end", () => res.end(`${req.method} ${req.headers.host} ${req.url} ${body}`));
  });
  app.on("upgrade", (req, socket) => { socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n"); socket.pipe(socket); });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const server = await startIngress({ port: 0, lookup: host => host.startsWith("app.") ? { port: app.address().port } : host.startsWith("broken.") ? { error: "service x does not exist" } : undefined });
  t.after(() => { for (const item of [app, server]) { item.closeAllConnections(); item.close(); } });
  const { port } = server.address();
  const ask = (host, options = {}, body) => new Promise((resolve, reject) => http.request({ host: "127.0.0.1", port, path: "/p?q=1", headers: { host }, ...options }, res => {
    let text = "";
    res.on("data", data => { text += data; }).on("end", () => resolve([res.statusCode, text]));
  }).on("error", reject).end(body));
  assert.deepEqual(await ask("app.localhost:8080", { method: "POST" }, "data"), [200, "POST app.localhost:8080 /p?q=1 data"]);
  await ask("app.localhost");
  assert.equal(connections.size, 2, "each request can reach another pod");
  assert.equal((await ask("broken.localhost"))[0], 503);
  assert.equal((await ask("none.localhost"))[0], 404);
  const socket = net.connect(port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nHost: app.localhost\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n"));
  let seen = "";
  socket.on("data", data => { seen += data; });
  while (!seen.includes("\r\n\r\n")) await once(socket, "data");
  assert.match(seen, /^HTTP\/1.1 101/);
  socket.write("ping");
  while (!seen.endsWith("ping")) await once(socket, "data");
  socket.destroy();
});

test("services get ports on this computer, also those behind an ingress", async () => {
  const calls = [], rules = [], kube = new Kubernetes({ relay: { api: async (method, url, [rule]) => { rules.push(rule); return [{ id: rules.length, host_port: rule.host_port }]; }, unforward: async id => { rules[id - 1] = null; } } });
  kube.api = async (method, url, body) => { calls.push([method, url.split("?")[0], body]); };
  const service = (name, spec) => ({ metadata: { namespace: "default", name, uid: name }, spec: { selector: { app: name }, ...spec } });
  await kube.setService(service("inside", { type: "ClusterIP", ports: [{ port: 80, targetPort: 8000 }] }));
  await kube.setService(service("node", { type: "NodePort", ports: [{ port: 80, nodePort: 31999 }] }));
  assert.deepEqual(rules.map(rule => [rule.port, rule.host_port]), [[31999, 31999]]);
  await kube.publish("node", []);
  assert.deepEqual(rules, [null]);
  assert.equal(calls.length, 0);

  await kube.setIngress(ingress("default", [["app.localhost", ["/", "inside"]]]));
  assert.match(kube.lookup("app.localhost", "/").error, /inside/);
  const [status, companion] = calls;
  assert.match(status[1], /ingresses\/web\/status$/);
  assert.equal(companion[1], "/api/v1/namespaces/default/services/td-inside");
  assert.deepEqual(companion[2].spec, { type: "NodePort", selector: { app: "inside" }, ports: [{ name: undefined, port: 80, targetPort: 8000, protocol: undefined }] });
  await kube.setService(service("td-inside", { type: "NodePort", ports: [{ port: 80, nodePort: 31998 }] }));
  assert.deepEqual(kube.lookup("app.localhost", "/"), { port: 31998 });
  assert.equal(calls.length, 2, "the second service is made once");

  const other = ingress("nginx", [["app.localhost", ["/", "x"]]]);
  other.spec.ingressClassName = "nginx";
  await kube.setIngress(other);
  assert.deepEqual(kube.lookup("app.localhost", "/"), { port: 31998 });
});

test("an ingress does not send requests to another cluster that has the port", async t => {
  const other = net.createServer().listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => other.close());
  const { port } = other.address(), rules = [], warnings = [];
  const kube = new Kubernetes({ relay: { api: async (method, url, [rule]) => { rules.push(rule); return [{ id: 1 }]; } }, warn: text => warnings.push(text) });
  kube.api = async () => {};
  await kube.setService({ metadata: { namespace: "default", name: "web", uid: "web" }, spec: { type: "NodePort", ports: [{ port: 80, nodePort: port }] } });
  await kube.setIngress(ingress("default", [["app.localhost", ["/", "web"]]]));
  assert.match(kube.lookup("app.localhost", "/").error, /is in use/);
  assert.deepEqual(rules, []);
  assert.match(warnings[0], /the port is in use/);
});

test("a service without ports does not end the cluster", async t => {
  const kube = new Kubernetes({ relay: {} });
  kube.api = async () => {};
  await kube.setService({ metadata: { namespace: "default", name: "ext", uid: "s" }, spec: { type: "ExternalName", externalName: "example.com", selector: { a: "b" } } });
  await kube.setIngress(ingress("default", [["app.localhost", ["/", "ext"]]]));
  const server = await startIngress({ port: 0, lookup: (host, url) => { if (url === "/broken") throw new TypeError("odd"); return kube.lookup(host, url); } });
  t.after(() => server.close());
  for (const path of ["/", "/broken"]) assert.equal(await new Promise(resolve => http.get({ host: "127.0.0.1", port: server.address().port, path, agent: false, headers: { Host: "app.localhost" } }, res => { res.resume(); resolve(res.statusCode); })), 503);
});

test("the ingress takes another port when its own is in use", async t => {
  const first = await startIngress({ port: 0, lookup: () => undefined }), { port } = first.address();
  const second = await startIngress({ port, lookup: () => undefined });
  t.after(() => { first.close(); second.close(); });
  assert.notEqual(second.address().port, port);
});

test("a directory with disks keeps its type of cluster", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-type-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(clusterType(undefined, undefined), "swarm");
  assert.equal(clusterType(dir, "k3s"), "k3s");
  fs.writeFileSync(path.join(dir, "vm1.img"), "");
  assert.equal(clusterType(dir), "swarm");
  assert.throws(() => clusterType(dir, "k3s"), /type docker, not k3s/);
  fs.writeFileSync(path.join(dir, "cluster.json"), '{"type":"k3s"}');
  assert.equal(clusterType(dir), "k3s");
});

test("a node's password has a hash that k3s reads, at a low cost", () => {
  assert.equal(hashPassword("secret", Buffer.from("0102030405060708", "hex")).split(":").slice(0, 5).join(":"), "$1:0102030405060708:1:8:1");
  assert.equal(Buffer.from(hashPassword("secret").split(":")[5], "base64").length, 64);
});

test("Kubernetes is started again when it ends while starting", async () => {
  const vm = states => ({ starts: 0, async run(script) {
    if (script.includes("docker start")) { this.starts++; return { rc: 0, output: "123\r\n" }; }
    return { rc: 0, output: script.includes("--tail 40") ? "last words" : states[Math.min(this.starts, states.length - 1)] };
  } });
  const seen = [], once = vm(["false", "true"]);
  await ready(once, "k3s-server", "VM 1", 1, async since => { seen.push(since); return seen.length > 1; }, 5, { wait: 0 });
  assert.equal(once.starts, 1);
  assert.deepEqual(seen, [123, 123], "only what the new start did counts");
  await assert.rejects(ready(vm(["false"]), "k3s-server", "VM 1", 1, async () => true, 5, { retries: 2, wait: 0 }),
    error => /stopped 3 times/.test(error.message) && error.log === "last words");
  await assert.rejects(ready(vm(["true"]), "k3s-server", "VM 1", 1, async () => false, 0.01, { wait: 5 }), /not ready after/);
});

test("Docker starts Kubernetes again when it ends later, but not on its own at the next boot", async () => {
  const asked = [], docker = status => async (...request) => { asked.push(request); return { status, json: { message: "no such container" } }; };
  const policy = { RestartPolicy: { Name: "unless-stopped" } };
  await keepRunning(docker(200), 0);
  await keepRunning(docker(200), 1);
  assert.deepEqual(asked, [["POST", "/containers/k3s-server/update", policy], ["POST", "/containers/k3s-1/update", policy], ["POST", "/containers/k3s-2/update", policy]]);
  await assert.rejects(keepRunning(docker(404), 1), /k3s-2 on VM 2 .*no such container/);

  const ran = [], vm = { run: async script => { ran.push(script); return { rc: 0, output: "" }; } };
  await prepareVM(undefined, vm, 0);
  await prepareVM(undefined, vm, 2);
  assert.match(ran[0], /^docker update --restart no k3s-server k3s-1 .*; docker stop k3s-server k3s-1 /, "the policy goes first");
  assert.match(ran[2], /^docker update --restart no k3s-3 .*; docker stop k3s-3 /);
});

test("a node that comes back is ready only once it reports again", async () => {
  const kube = new Kubernetes({});
  let status = "True", renewTime = "2026-12-24T00:00:10.000000Z";
  kube.api = async (method, url) => url.includes("/leases/") ? { spec: { renewTime } } : { status: { conditions: [{ type: "Ready", status }] } };
  const start = Date.parse("2026-12-24T00:01:00Z") / 1000;
  assert.equal(await kube.isReady(1), true);
  assert.equal(await kube.isReady(1, start), false);
  renewTime = "2026-12-24T00:01:05.000000Z";
  assert.equal(await kube.isReady(1, start), true);
  status = "False";
  assert.equal(await kube.isReady(1, start), false);
});

test("the dashboard sees deployments, scales and restarts them", async () => {
  const calls = [], kube = new Kubernetes({});
  kube.api = async (method, url, body) => { calls.push([method, url, body]); };
  const metadata = { namespace: "default", name: "web", generation: 2, creationTimestamp: "2026-12-24T00:00:00Z" };
  const template = { spec: { containers: [{ image: "nginx" }] } };
  kube.workloads.set("a", { kind: "Deployment", metadata, spec: { replicas: 3, template }, status: { observedGeneration: 2, readyReplicas: 1, updatedReplicas: 3 } });
  kube.workloads.set("b", { kind: "DaemonSet", metadata: { ...metadata, name: "agent" }, spec: { template }, status: { observedGeneration: 1, desiredNumberScheduled: 2, numberReady: 2 } });
  const [agent, web] = kube.summary().workloads;
  assert.deepEqual([web.name, web.ready, web.wanted, web.current, web.image], ["web", 1, 3, true, "nginx"]);
  assert.deepEqual([agent.name, agent.ready, agent.wanted, agent.current], ["agent", 2, 2, false]);
  await kube.workloadAction({ action: "scale", id: "Deployment/default/web", replicas: 2 });
  await kube.workloadAction({ action: "restart", id: "DaemonSet/default/agent" });
  assert.deepEqual(calls[0], ["PATCH", "/apis/apps/v1/namespaces/default/deployments/web/scale", { spec: { replicas: 2 } }]);
  assert.equal(calls[1][1], "/apis/apps/v1/namespaces/default/daemonsets/agent");
  for (const bad of [{ action: "scale", id: "Deployment/default/web", replicas: -1 }, { action: "scale", id: "DaemonSet/default/agent", replicas: 1 },
    { action: "restart", id: "Deployment/../web" }, { action: "restart", id: "constructor/default/web" }, { action: "delete", id: "Deployment/default/web" }]) {
    await assert.rejects(kube.workloadAction(bad), /Unknown workload/);
  }
  assert.equal(calls.length, 2);
});

test("the ingress asks again when a pod stops, but only if that is safe", async t => {
  let connections = 0;
  const app = net.createServer(socket => {
    socket.on("error", () => {});
    if (++connections % 3) return socket.destroy();
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"));
  }).listen(0, "127.0.0.1");
  await once(app, "listening");
  const server = await startIngress({ port: 0, lookup: () => ({ port: app.address().port }) });
  t.after(() => { app.close(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const page = await fetch(url);
  assert.deepEqual([page.status, await page.text(), connections], [200, "ok", 3]);
  assert.equal((await fetch(url, { method: "POST", body: "order" })).status, 502);
  assert.equal(connections, 4);
});

test("what takes minutes tells how far it is", () => {
  const said = [], step = steps(2, text => said.push(text));
  step("Booting");
  step("Joining");
  assert.deepEqual(said, ["Step 1 of 2: Booting", "Step 2 of 2: Joining"]);
});

test("images for pods go to every node, and a wrong name to none", async () => {
  const ran = [], members = [1, 3].map(number => ({ number, vm: { run: async script => { ran.push([number, script]); return /missing/.test(script)
    ? { rc: 1, output: 'time="x" level=error msg="pulling image: rpc error: code = NotFound desc = failed to resolve reference \\"docker.io/library/missing:1\\": docker.io/library/missing:1: not found"\n' } : { rc: 0, output: "" }; } } }));
  await pullForPods(members, ["redis:7-alpine", "ghcr.io/a/b@sha256:12"]);
  assert.deepEqual(ran.map(([number]) => number).sort(), [1, 1, 3, 3]);
  assert.ok(ran.some(([, script]) => script.startsWith("docker exec k3s-3 crictl pull ghcr.io/a/b@sha256:12")));
  ran.length = 0;
  await assert.rejects(pullForPods(members, ["redis", "a;b"]), /"a;b" is not the name of an image/);
  await assert.rejects(pullForPods(members, ["-x"]), /not the name/);
  assert.equal(ran.length, 0);
  await assert.rejects(pullForPods(members, ["missing:1"]), { message: /^VM [13] cannot get missing:1: docker\.io\/library\/missing:1: not found$/ });
});

test("while the server is away, one question is asked for all lists", { timeout: 20000 }, async t => {
  const asked = [], kube = new Kubernetes({ relay: {} });
  // Its pauses do not keep the process alive. In a cluster, the relay does.
  const alive = setInterval(() => {}, 1000);
  t.after(() => { clearInterval(alive); kube.stopped = true; kube.retry.abort(); });
  let up = false;
  kube.request = async (method, url) => { asked.push(url); if (!up) throw new Error("refused"); return { statusCode: 200, resume() {} }; };
  const all = Promise.all(Array.from({ length: 8 }, () => kube.answers()));
  while (!asked.length) await new Promise(resolve => setTimeout(resolve, 50));
  up = true;
  await all;
  assert.deepEqual(asked, ["/readyz", "/readyz"]);
});

test("a container whose log was broken by a crash is made again", { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-logs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const line = text => `${JSON.stringify({ log: `${text}\n`, stream: "stderr", time: "2027-01-01T17:59:38Z" })}\n`;
  const logs = { good: line("one") + line('says {"log":"x"}') + line("zero \0"), empty: "", zeros: line("one") + "\0".repeat(3000) + line("two"), half: line("one") + line("two").slice(0, 15) + line("three") };
  for (const [name, text] of Object.entries(logs)) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\ncase "$1" in inspect) [ "$4" != none ] && echo "${dir}/$4" ;; rm) echo "$3" >> "${dir}/removed" ;; esac\n`, { mode: 0o755 });
  const { status, stderr } = spawnSync("sh", ["-c", dropBrokenLogs("good empty zeros none half")], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.deepEqual([status, stderr], [0, ""]);
  assert.equal(fs.readFileSync(path.join(dir, "removed"), "utf8"), "zeros\nhalf\n");
});
