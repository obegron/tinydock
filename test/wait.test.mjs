import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { check, listening, parseTargets, probesOf, stillWaiting, waitText } from "../lib/wait.mjs";

const tcp = (...ports) => ports.map(([address, port], i) => `   ${i}: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0 0 0 0 0 9`).join("\n");
const ALL = "00000000", HERE = "0100007F";

// Containers as { name, state, code, health, ports: { "80/tcp": 8080 }, exposed, sockets, labels }
function lab(containers, { services, closed = [] } = {}) {
  const docker = async path => {
    if (path.startsWith("/containers/json")) return containers.map(({ name, state = "running", labels, vm }) => ({ Id: `id-${name}`, Names: [`/${name}`], State: state, Labels: labels, VM: vm }));
    if (path.startsWith("/services")) return services;
    const one = containers.find(({ name }) => path === `/containers/id-${name}/json`);
    const { name, state = "running", code = 0, health, ports = {}, exposed = [] } = one;
    return { State: { Status: state, Running: ["running", "paused"].includes(state), Paused: state === "paused", Restarting: state === "restarting", ExitCode: code, Pid: containers.indexOf(one), ...(health && { Health: { Status: health, Log: [{ Output: "no\nnot yet\n" }] } }) }, Name: name,
      Config: { ExposedPorts: Object.fromEntries(exposed.map(port => [port, {}])) }, HostConfig: { NetworkMode: "bridge" }, NetworkSettings: { Ports: Object.fromEntries(Object.entries(ports).map(([key, port]) => [key, [{ HostPort: String(port) }, { HostPort: String(port) }]])) } };
  };
  return { docker, inside: async (_, script) => containers[/\/proc\/(\d+)\//.exec(script)[1]].sockets ?? "", probe: { port: async port => closed.includes(port) ? "is closed on this computer" : undefined, url: async () => undefined } };
}
const look = async (names, ...all) => (await check({ targets: parseTargets(names), ...lab(...all) })).results.map(({ ready, failed, text }) => `${ready ? "ready" : failed ? "failed" : "not yet"}: ${text}`);

test("a container is ready when its published ports are open inside and from here", async () => {
  const web = { name: "web", ports: { "80/tcp": 8080 }, exposed: ["80/tcp", "443/tcp"] };
  assert.deepEqual(await look(["web"], [web]), ["not yet: does not listen on port 80 yet"]);
  assert.deepEqual(await look(["web"], [{ ...web, sockets: tcp([ALL, 3000]) }]), ["not yet: does not listen on port 80 yet, but on 3000"]);
  assert.deepEqual(await look(["web"], [{ ...web, sockets: tcp([HERE, 80]) }]), ["not yet: listens on port 80 only for itself (127.0.0.1). It must listen on 0.0.0.0"]);
  const open = { ...web, sockets: tcp([ALL, 80]) };
  assert.deepEqual(await look(["web"], [open]), ["ready: answers on port 8080"]);
  assert.deepEqual(await look(["web"], [open], { closed: [8080] }), ["not yet: listens, but port 8080 is closed on this computer"]);
  assert.deepEqual((await check({ targets: parseTargets(["web"]), busy: new Set([8080]), ...lab([open]) })).results[0].text, "listens, but port 8080 belongs to another program on this computer. Publish another one");
  assert.deepEqual(await look(["web"], [{ ...open, health: "starting" }]), ["not yet: is not healthy yet: not yet"]);
  assert.deepEqual(await look(["web"], [{ ...open, health: "healthy" }]), ["ready: answers on port 8080 and is healthy"]);
});

test("a port that another program has ends the wait", async () => {
  const web = { name: "web", ports: { "80/tcp": 8080 }, sockets: tcp([ALL, 80]) }, { results } = await check({ targets: parseTargets(["web"]), busy: new Set([8080]), ...lab([web]) });
  assert.equal(results[0].taken, true);
});

test("without published ports, one that the image names is enough", async () => {
  const queue = { name: "queue", exposed: ["5672/tcp", "15672/tcp", "53/udp"] };
  assert.deepEqual(await look(["queue"], [queue]), ["not yet: does not listen on port 5672 or 15672 yet"]);
  assert.deepEqual(await look(["queue"], [{ ...queue, sockets: tcp([ALL, 5672]) }]), ["ready: answers on port 5672"]);
  assert.deepEqual(await look(["job"], [{ name: "job" }]), ["ready: runs. It names no port, listens nowhere so far and has no health check, so more cannot be said"]);
  assert.deepEqual(await look(["job"], [{ name: "job", sockets: tcp([ALL, 3000]) }]), ["ready: answers on port 3000"]);
});

test("what has ended, stands still or does not exist", async () => {
  assert.deepEqual(await look(["a", "b", "c", "d", "e"], [{ name: "a", state: "exited" }, { name: "b", state: "exited", code: 3 }, { name: "c", state: "paused" }, { name: "d", state: "restarting", code: 1 }]), [
    "ready: is done, with exit code 0", "failed: ended with exit code 3: docker logs b", "not yet: is paused: docker unpause c", "not yet: starts again and again (exit code 1): docker logs d", "failed: is no container and no service here"]);
});

test("services of a swarm need all their containers, and those of Compose go by their short name", async () => {
  const labels = { "com.docker.swarm.service.name": "shop_api" }, task = { name: "shop_api.1.x", labels, exposed: ["80/tcp"], sockets: tcp([ALL, 80]) };
  const service = { Spec: { Name: "shop_api" }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 2 }, Endpoint: { Ports: [{ Protocol: "tcp", PublishedPort: 8000 }] } };
  assert.deepEqual(await look(["shop_api"], [task], { services: [service] }), ["not yet: has 1 of 2 containers: docker service ps shop_api"]);
  const enough = { ...service, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } };
  assert.deepEqual(await look(["shop_api"], [task], { services: [enough] }), ["ready: answers on port 8000"]);
  const during = (State, Message) => look(["shop_api"], [task], { services: [{ ...enough, UpdateStatus: { State, Message } }] });
  assert.deepEqual(await during("updating"), ["not yet: is being updated: docker service ps shop_api"]);
  assert.deepEqual(await during("paused", "task x failed"), ["failed: stopped in the middle of an update: task x failed"]);
  assert.deepEqual(await during("completed"), ["ready: answers on port 8000"]);
  assert.deepEqual(await look(["shop_api"], [{ ...task, sockets: "" }], { services: [enough] }), ["not yet: shop_api.1.x does not listen on port 80 yet"]);
  assert.deepEqual(await look(["db"], [{ name: "shop-db-1", labels: { "com.docker.compose.service": "db" }, exposed: ["1/tcp"] }]), ["not yet: shop-db-1 does not listen on port 1 yet"]);
  // Without names: services, and containers that belong to none
  const { targets } = await check({ targets: [], ...lab([task, { name: "alone" }, { name: "old", state: "exited" }], { services: [enough] }) });
  assert.deepEqual(targets.map(({ key }) => key), ["shop_api", "alone"]);
  assert.deepEqual((await check({ targets, known: new Map([["alone", { name: "alone", ready: true, text: "known" }]]), ...lab([task], { services: [enough] }) })).results[1].text, "known");
});

test("a port must stay open, and an address answer well", async () => {
  const servers = [], listen = async server => { servers.push(server.listen(0, "127.0.0.1")); await new Promise(resolve => server.once("listening", resolve)); return server.address().port; };
  try {
    const { port, url } = probesOf("127.0.0.1");
    assert.equal(await port(await listen(net.createServer(() => {})), 50), undefined);
    assert.equal(await port(await listen(net.createServer(socket => socket.end())), 500), "closes connections at once");
    let status = 503;
    const web = await listen(http.createServer((_, res) => res.writeHead(status).end()));
    assert.equal(await url(`http://127.0.0.1:${web}/`), "answers with status 503");
    status = 302;
    assert.equal(await url(`http://127.0.0.1:${web}/`), undefined);
    servers.at(-1).close();
    servers.at(-1).closeAllConnections();
    assert.match(await url(`http://127.0.0.1:${web}/`), /does not answer \(/);
    assert.equal(await port(web), "is closed on this computer");
  } finally { for (const server of servers) server.close(); }
});

test("targets are names, ports or addresses", () => {
  assert.deepEqual(parseTargets(["web", "8080", "http://localhost:1/x"]).map(({ name, port, url }) => name || port || url), ["web", 8080, "http://localhost:1/x"]);
  assert.throws(() => parseTargets(["70000"]), /not a port/);
  assert.throws(() => parseTargets(["localhost:80"]), /is not a name, a port or an address/);
  assert.deepEqual([...listening(tcp([ALL, 80], [HERE, 81])).open], [80]);
  assert.equal(waitText({ name: "web", text: "answers", ready: true }, 12345), "web answers, after 12.3 s");
});

test("a long wait says what is missing, and how to go on without it", () => {
  const results = [{ name: "edge", ready: true, text: "answers" }, { name: "loop", ready: false, text: "does not listen on port 80 yet" }];
  assert.deepEqual(stillWaiting(results, true), ["still waiting: loop does not listen on port 80 yet", "if this is no server, name the others: tinydock wait edge"]);
  assert.equal(stillWaiting(results, false).length, 1);
});
