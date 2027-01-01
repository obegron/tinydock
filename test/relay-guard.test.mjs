import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import net from "node:net";
import { createRequire } from "node:module";
import { Relay } from "../lib/relay.mjs";

const WebSocket = createRequire(createRequire(import.meta.url).resolve("rootlessrelay"))("ws");

test("web pages reach neither the network of a VM nor its Docker API", { timeout: 20000 }, async t => {
  const relay = await new Relay().start();
  t.after(() => relay.stop());
  const join = headers => new Promise(resolve => {
    const socket = new WebSocket(relay.wsUrl, { headers });
    socket.on("open", () => { socket.terminate(); resolve(true); }).on("error", () => resolve(false));
  });
  assert.equal(await join({}), true);
  assert.equal(await join({ Origin: "http://evil.example" }), false);
  assert.equal(await join({ Origin: "null" }), false);

  // No VM has this address, so the relay hangs up on a request that it gets.
  const docker = await relay.forwardLocal("10.0.2.15", 2375), web = await relay.forwardLocal("10.0.2.15", 80);
  const status = (port, headers, path = "/") => new Promise(resolve => http.get({ host: "127.0.0.1", port, path, headers, agent: false }, res => { res.resume(); resolve(res.statusCode); }).on("error", error => resolve(error.code)));
  const page = { Origin: "http://evil.example" };
  assert.equal(await status(docker.host_port, {}), "ECONNRESET");
  assert.equal(await status(docker.host_port, page), 403);
  assert.equal(await status(docker.host_port, { Host: "evil.example" }), 403);
  assert.equal(await status(docker.host_port, { "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await status(web.host_port, page), "ECONNRESET", "a published port is for everybody");

  // The head can come in parts.
  const slow = net.connect(docker.host_port, "127.0.0.1");
  slow.write("POST /build?remote=x HTTP/1.1\r\nHost: 127.0.0.1\r\nOri");
  setTimeout(() => slow.write("gin: http://evil.example\r\n\r\n"), 100);
  assert.match(String((await once(slow, "data"))[0]), /^HTTP\/1.1 403 /);

  // Its own API, which could open another way to Docker's
  assert.equal(await status(relay.adminPort, page, "/api/rules"), 403);
  assert.equal(await status(relay.adminPort, { Host: "evil.example" }, "/api/rules"), 403);
  assert.equal(await status(relay.proxyPort, page), 403);
  assert.ok(Array.isArray(await relay.api("GET", "/api/rules")));

  // Also after a reset, which opens all ports again
  await (await relay.closeConnections())();
  assert.equal(await status(docker.host_port, page), 403);
});
