import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { AutoForward } from "../lib/autoforward.mjs";
import { followPulls } from "../lib/web/images.mjs";
import { dockerServer, pullAnswer, startDockerProxy } from "../lib/docker-proxy.mjs";
import { requestGate } from "../lib/gate.mjs";

// `docker run --rm` waits on /containers/ID/wait: headers come at once, the
// body only when the container exits. If the VM connection breaks first,
// the client must get an error, not wait forever.
test("a VM connection that breaks after the headers ends the client's response", { timeout: 15000 }, async t => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.flushHeaders();
    setTimeout(() => req.socket.destroy(), 200);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: upstream.address().port, fastPullEnabled: false });
  t.after(() => { proxy.close(); proxy.closeAllConnections?.(); upstream.close(); upstream.closeAllConnections(); });

  const outcome = await new Promise(resolve => {
    const req = http.request({ host: "127.0.0.1", port: proxy.address().port, method: "POST", path: "/v1.54/containers/x/wait?condition=removed" }, res => {
      assert.equal(res.statusCode, 200);
      res.on("aborted", () => resolve("aborted"));
      res.on("error", () => resolve("error"));
      res.on("end", () => resolve("end"));
      res.resume();
    });
    req.on("error", () => resolve("error"));
    req.end();
  });
  assert.notEqual(outcome, "end");
});

// Root in the VM can answer in place of Docker.
test("an answer that Node would not write does not end tinydock", { timeout: 15000 }, async t => {
  for (const [line, status] of [["200 a\x01b", 200], ["099 low", 502], ["200 \xff", 200]]) {
    const upstream = net.createServer(socket => socket.on("error", () => {}).once("data", () => socket.end(Buffer.from(`HTTP/1.1 ${line}\r\nContent-Length: 2\r\n\r\nok`, "latin1")))).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: upstream.address().port, fastPullEnabled: false });
    t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); });
    const answer = await fetch(`http://127.0.0.1:${proxy.address().port}/info`);
    assert.deepEqual([answer.status, await answer.text()], [status, "ok"]);
  }
});

async function proxyTo(t, handler, options = {}) {
  const upstream = http.createServer(handler);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = upstream.address().port;
  const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort, fastPullEnabled: false, ...options });
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });
  return { url: `http://127.0.0.1:${proxy.address().port}`, upstreamPort };
}

test("a pull that fails on the host and in the VM ends with an error that every client sees", { timeout: 15000 }, async t => {
  const { url } = await proxyTo(t, (req, res) => res.writeHead(404).end(JSON.stringify({ message: "manifest unknown" })), { fastPullEnabled: true });
  // Pull by digest is always left to the VM, so this needs no network.
  const response = await fetch(`${url}/images/create?fromImage=alpine&tag=sha256:${"0".repeat(64)}`, { method: "POST" });
  // Testcontainers does not read errors in the stream, so nothing must say 200 first.
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { message: "manifest unknown" });
});

test("a pull that fails after it has begun reports the error in the stream", () => {
  const sent = [], res = { writeHead: status => sent.push(status), write: text => sent.push(text), end: () => sent.push("end") };
  const answer = pullAnswer(res);
  answer.emit({ status: "Pulling from x" }, { open: false });
  assert.deepEqual(sent, []);
  answer.emit({ status: "Pulling fs layer" });
  answer.fail("gone", 404);
  assert.deepEqual(sent, [200, '{"status":"Pulling from x"}\r\n', '{"status":"Pulling fs layer"}\r\n',
    '{"error":"gone","errorDetail":{"message":"gone"}}\r\n', "end"]);
});

test("starting a container fails when another program has its host port", { timeout: 15000 }, async t => {
  const other = http.createServer().listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => other.close());
  const busy = other.address().port, starts = [];
  let forwards;
  const { url, upstreamPort } = await proxyTo(t, (req, res) => {
    if (req.url.endsWith("/start")) { starts.push(req.url); return res.writeHead(204).end(); }
    res.end(JSON.stringify({ HostConfig: { PortBindings: { "80/tcp": [{ HostPort: String(busy) }], "81/tcp": [{ HostPort: "" }] } } }));
  }, { checkPorts: id => forwards.portProblem(id) });
  forwards = new AutoForward({ relay: {}, upstreamPort });
  const refused = await fetch(`${url}/v1.54/containers/web/start`, { method: "POST" });
  assert.equal(refused.status, 500);
  assert.match((await refused.json()).message, new RegExp(`Port ${busy} on this computer is in use by another program or container`));
  assert.equal(starts.length, 0);
  // A restart can find the port still held by our own rule.
  forwards.held.add(`${busy}/tcp`);
  assert.equal((await fetch(`${url}/v1.54/containers/web/start`, { method: "POST" })).status, 204);
});

test("one busy port does not take the container's other ports with it", async () => {
  const warnings = [], relay = { api: async (m, p, batch) => {
    if (batch.some(r => r.host_port === 80)) throw new Error("409 EADDRINUSE");
    return batch.map(r => ({ ...r, id: r.port }));
  } };
  const f = new AutoForward({ relay, vmIp: "x", warn: m => warnings.push(m) });
  const summary = { Names: ["/web"], Ports: [80, 81].map(PublicPort => ({ PublicPort, Type: "tcp" })) };
  await f.add("a", summary);
  await f.add("a", summary);
  assert.deepEqual(f.byContainer.get("a").map(r => r.port), [81]);
  assert.match(f.failed.get("a").get("80/tcp"), /in use/);
  assert.equal(warnings.length, 1, "reported once, not on every retry");
});

test("a port that is published for this computer only stays closed to others", async () => {
  const rules = [], relay = { api: async (m, p, batch) => batch.map(rule => rules.push(rule) && { ...rule, id: rule.port }) };
  const Ports = [[80, "127.0.0.1"], [81, "0.0.0.0"], [82, "127.0.0.1"], [82, "0.0.0.0"], [83, "::1"]].map(([PublicPort, IP]) => ({ PublicPort, IP, Type: "tcp" }));
  const addresses = async bind => {
    rules.length = 0;
    await new AutoForward({ relay, vmIp: "x", bind }).add("a", { Ports });
    return rules.map(rule => rule.bind_address);
  };
  assert.deepEqual(await addresses("0.0.0.0"), ["127.0.0.1", "0.0.0.0", "0.0.0.0", "127.0.0.1"]);
  assert.deepEqual(await addresses("127.0.0.2"), Array(4).fill("127.0.0.2"));
});

test("the dashboard can follow pulls made by other clients", { timeout: 15000 }, async t => {
  const events = ['{"status":"Pulling fs layer","id":"a"}', '{"status":"Downloading","id":"a","progressDetail":{"current":1,"total":4}}'];
  const upstream = http.createServer((req, res) => {
    if (req.url.includes("missing")) return res.end('{"errorDetail":{"message":"no such image"},"error":"no such image"}');
    // Split inside an event, as network chunks can be.
    const text = events.join("\r\n") + "\r\n";
    res.write(text.slice(0, 50));
    setTimeout(() => res.end(text.slice(50)), 50);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: upstream.address().port, fastPullEnabled: false });
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });
  const seen = [];
  followPulls(proxy, m => seen.push(m));
  const pull = async (image, headers) => {
    const text = await (await fetch(`http://127.0.0.1:${proxy.address().port}/v1.54/images/create?fromImage=${image}&tag=1`, { method: "POST", headers })).text();
    await new Promise(r => setTimeout(r, 50));
    return text;
  };
  assert.equal(await pull("redis"), events.join("\r\n") + "\r\n", "the client's own stream is unchanged");
  assert.deepEqual(seen.filter(m => !m.done).at(-1).progress.phase, "downloading");
  assert.deepEqual([seen.at(-1).done, seen.at(-1).error, seen.at(-1).text], [true, false, "Pulled redis:1"]);
  await pull("missing");
  assert.deepEqual([seen.at(-1).reference, seen.at(-1).error, seen.at(-1).text], ["missing:1", true, "no such image"]);
  const before = seen.length;
  await pull("redis", { "X-Tinydock-Dashboard": "1" });
  assert.equal(seen.length, before, "its own pulls are not reported twice");
});

test("a request that is broken, or a client that leaves, does not end tinydock", { timeout: 15000 }, async t => {
  const gate = requestGate(), { url } = await proxyTo(t, (req, res) => { req.resume(); res.end("{}"); }, { gate, checkPorts: async () => null });
  const open = async text => { const socket = net.connect(Number(new URL(url).port), "127.0.0.1").on("error", () => {}); await once(socket, "connect"); socket.write(text.replaceAll("\n", "\r\n")); return socket; };
  const status = async text => String(await once(await open(text), "data")).split(" ")[1];
  assert.equal(await status("GET // HTTP/1.1\nHost: localhost\n\n"), "400");
  assert.equal(await status("POST /containers/%zz/start HTTP/1.1\nHost: localhost\nContent-Length: 0\n\n"), "400");
  const half = await open("POST /v1.47/containers/create HTTP/1.1\nHost: localhost\nContent-Length: 500\n\n{");
  await sleep(50);
  half.destroy();
  const closed = await gate.close(0), raw = await open("POST /v1.47/exec/a/start HTTP/1.1\nHost: localhost\nConnection: Upgrade\nUpgrade: tcp\n\n");
  await sleep(50);
  raw.resetAndDestroy();
  await sleep(50);
  closed();
  await sleep(50);
  assert.equal((await fetch(`${url}/version`)).status, 200);
});

test("Ctrl-C also ends a pull that the VM does itself", { timeout: 15000 }, async t => {
  const begun = Promise.withResolvers(), ended = Promise.withResolvers();
  const { url } = await proxyTo(t, (req, res) => { res.writeHead(200).write("{}\r\n"); res.on("close", ended.resolve); begun.resolve(); }, { fastPullEnabled: true });
  const leave = new AbortController();
  const pull = fetch(`${url}/images/create?fromImage=alpine&tag=sha256:${"0".repeat(64)}`, { method: "POST", signal: leave.signal }).then(answer => answer.text()).catch(() => {});
  await begun.promise;
  leave.abort();
  await Promise.all([pull, ended.promise]);
});

test("an upload may take as long as it needs", () => assert.equal(dockerServer(() => {}).requestTimeout, 0));
