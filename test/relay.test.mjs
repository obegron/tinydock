import assert from "node:assert/strict";
import { once } from "node:events";
import dgram from "node:dgram";
import net from "node:net";
import test from "node:test";
import { Relay } from "../lib/relay.mjs";
import { AutoForward } from "../lib/autoforward.mjs";
import { reconnect, resolvConf } from "../lib/snapshot/network.mjs";

const ip = "10.0.2.15";

test("only the default guest network tries ARP before DHCP renewal", () => {
  assert.match(reconnect(ip, {}), /arping .*&& exit 0[\s\S]*kill -USR1/);
  const fallback = reconnect("10.0.2.16", {});
  assert.doesNotMatch(fallback, /arping/);
  assert.match(fallback, /kill -USR1/);
  for (const key of ["GATEWAY_IP", "DHCP_START", "DHCP_END"]) {
    assert.equal(reconnect(ip, { [key]: "custom" }), fallback);
  }
  // A different DNS server no longer rules out the ARP path.
  assert.match(reconnect(ip, { DNS_SERVER_IP: "192.168.0.1" }), /arping/);
});

test("restores write the restoring host's DNS before reconnecting", () => {
  const conf = resolvConf("192.168.0.27", ["corp.example", "lab.example"]);
  assert.equal(conf, "nameserver 192.168.0.27\nsearch corp.example lab.example\n");
  const script = reconnect(ip, {}, conf);
  assert.ok(script.indexOf("/etc/resolv.conf") < script.indexOf("arping"));
  assert.match(script, /search="%s".*'corp\.example lab\.example' > \/etc\/udhcpc\/udhcpc\.conf/);
  assert.match(reconnect(ip, {}, resolvConf("10.0.0.1")), /rm -f \/etc\/udhcpc\/udhcpc\.conf/);
  assert.doesNotMatch(reconnect(ip, {}), /resolv\.conf/);
  assert.throws(() => resolvConf("dns.example"), /Invalid DNS server/);
  assert.throws(() => resolvConf("10.0.0.1", ["a'b"]), /search/);
});

test("local relay returns the bound Docker API port", async t => {
  const relay = new Relay();
  t.after(() => relay.stop());
  await relay.start();
  assert.ok(relay.wsPort && relay.adminPort && relay.proxyPort);
  const rule = await relay.forwardLocal(ip, 2375);
  assert.ok(rule.host_port > 0);
  await relay.unforward(rule.id);
});

test("IPC handles early assignments, releases, cancellation and shutdown", async t => {
  const relay = new Relay();
  t.after(() => relay.stop());
  await relay.start();
  const send = (type, vmIP) => relay.child.emit("message", { type, vmIP, sessionId: "vm" });
  send("vm-ip", ip);
  await relay.waitForIP(ip);
  send("vm-ip-released", ip);
  const cancel = new AbortController();
  const waiting = relay.waitForIP(ip, cancel.signal);
  send("vm-ip", "10.0.2.16");
  cancel.abort(new Error("cancelled"));
  await assert.rejects(waiting, /cancelled/);
  const next = relay.waitForIP(ip);
  send("vm-ip", "10.0.2.17");
  send("vm-ip", ip);
  await next;
  const shutdown = assert.rejects(relay.waitForIP("10.0.2.18"), /Relay stopped/);
  await relay.stop();
  await shutdown;
});

// Windows reserves blocks of UDP ports, and gives out TCP ports in a row. So a
// free UDP port comes first, and TCP uses the same number. A reserved block can have 100 ports.
async function listenWhereUdpIsFree() {
  for (let attempt = 1; ; attempt++) {
    const udp = dgram.createSocket("udp4");
    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    const server = net.createServer().listen(udp.address().port, "127.0.0.1");
    try {
      await once(server, "listening");
      return server;
    } catch (error) {
      if (attempt === 500) throw error;
    } finally { await new Promise(resolve => udp.close(resolve)); }
  }
}

test("IPC restore surfaces a failed bind and leaves no partial batch", async t => {
  const server = await listenWhereUdpIsFree();
  t.after(() => server.close());
  const relay = new Relay();
  t.after(() => relay.stop());
  await relay.start();
  const f = new AutoForward({ relay, vmIp: ip, portMap: new Map([[25432, server.address().port]]) });
  f.watch = () => {};
  const containers = [{ Id: "pg", Ports: ["udp", "tcp"].map(Type => ({ PublicPort: 25432, Type })) }];
  await assert.rejects(f.start(containers), /409.*EADDRINUSE/);
  assert.deepEqual(await relay.api("GET", "/api/rules"), []);
  await new Promise(resolve => server.close(resolve));
  await f.start(containers);
  assert.equal((await relay.api("GET", "/api/rules")).length, 2);
  await f.stop();
  assert.deepEqual(await relay.api("GET", "/api/rules"), []);
});

test("a port that another program takes during a checkpoint is reported, and comes back", async t => {
  const free = await listenWhereUdpIsFree(), { port } = free.address();
  await new Promise(resolve => free.close(resolve));
  const relay = new Relay();
  t.after(() => relay.stop());
  await relay.start();
  const warnings = [], f = new AutoForward({ relay, vmIp: ip, warn: text => warnings.push(text) });
  f.watch = () => {};
  f.get = async path => path === "/containers/json" ? [{ Id: "web" }]
    : path === "/services" ? null : { Name: "/web", NetworkSettings: { Ports: { "80/tcp": [{ HostPort: String(port) }] } } };
  const api = await relay.forwardLocal(ip, 2375);
  await f.start();
  const open = async () => (await relay.api("GET", "/api/rules")).map(({ host_port }) => host_port).sort();
  assert.deepEqual(await open(), [api.host_port, port].sort());

  const reopen = await relay.closeConnections();
  const thief = net.createServer().listen(port, "127.0.0.1");
  t.after(() => thief.close());
  await once(thief, "listening");
  await reopen();
  assert.deepEqual(await open(), [api.host_port], "the checkpoint goes on, with the other ports");
  await f.reconcile();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^web is not reachable/);
  await new Promise(resolve => thief.close(resolve));
  await f.reconcile();
  assert.deepEqual(await open(), [api.host_port, port].sort());
  await (await relay.closeConnections())();
  await f.stop();
  assert.deepEqual(await open(), [api.host_port]);
});

test("explicit remaps use one live Docker list for readiness and port checks", async t => {
  const { probeDocker, checkPorts } = await import("../lib/snapshot/ports.mjs");
  const calls = [];
  const signal = new AbortController().signal;
  const ports = new Map([[25432, 5432]]);
  const containers = [{ Id: "db", Ports: [{ PublicPort: 25432, Type: "tcp" }] }];
  let reply = Response.json(containers);
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push(url);
    assert.equal(opts.redirect, "error");
    assert.ok(opts.signal instanceof AbortSignal);
    return reply;
  });

  const list = await probeDocker(1234, ports, signal);
  assert.deepEqual(list, containers);
  checkPorts(ports, list);
  assert.deepEqual(calls, ["http://127.0.0.1:1234/containers/json"]);

  reply = Response.json([]);
  const empty = await probeDocker(1234, ports, signal);
  assert.throws(() => checkPorts(ports, empty), /no container publishes/);
  for (reply of [Response.json({}), Response.json(containers, { status: 500 })]) {
    await assert.rejects(probeDocker(1234, ports, signal), /Cannot list/);
  }
  reply = new Response("OK");
  assert.equal(await probeDocker(1234, new Map(), signal), undefined);
  assert.equal(calls.at(-1), "http://127.0.0.1:1234/_ping");
  reply = new Response("not ready");
  await assert.rejects(probeDocker(1234, new Map(), signal), /ping failed/);
});

test("the relay is asked without fetch(), and tells when it is gone", async t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("no fetch here"); });
  const relay = new Relay();
  t.after(() => relay.stop());
  await relay.start();
  const rule = await relay.forwardLocal(ip, 80);
  assert.ok(rule.host_port > 0);
  await assert.rejects(relay.api("GET", "/api/none"), /relay GET \/api\/none: 404/);
  await relay.unforward(rule.id);
  assert.deepEqual(await relay.api("GET", "/api/rules"), []);
  await relay.stop();
  await assert.rejects(relay.api("GET", "/api/rules"), /the relay does not answer: .*ECONNREFUSED/);
});
