import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { guard, openWarning, refusal } from "../lib/api-guard.mjs";

const refused = (headers, address = "127.0.0.1") => refusal({ headers }, address) !== undefined;

test("programs on this computer can use the Docker API, and web pages cannot", () => {
  for (const host of ["127.0.0.1:2375", "localhost:2375", "[::1]:2375", "api.moby.localhost", "127.0.0.2", undefined]) assert.equal(refused({ host }), false, host);
  assert.equal(refused({ host: "evil.example:2375" }), true);
  assert.equal(refused({ host: "127.0.0.1:2375", origin: "http://evil.example" }), true);
  assert.equal(refused({ host: "127.0.0.1:2375", origin: "null" }), true);
  assert.equal(refused({ host: "127.0.0.1:2375", "sec-fetch-site": "cross-site" }), true);
  // The address bar of a browser, and Node's fetch
  assert.equal(refused({ host: "127.0.0.1:2375", "sec-fetch-site": "none" }), false);
  assert.equal(refused({ host: "127.0.0.1:2375", "sec-fetch-mode": "cors" }), false);
});

test("an API that is open to other computers answers to their name for it", () => {
  assert.equal(refused({ host: "build-server:2375" }, "0.0.0.0"), false);
  assert.equal(refused({ host: "build-server:2375", origin: "http://evil.example" }, "0.0.0.0"), true);
  // A page whose own name leads to the address, which is all that a browser says about it
  const browser = { "accept-language": "" };
  assert.equal(refused({ host: "evil.example:2375", ...browser }, "0.0.0.0"), true);
  assert.equal(refused({ host: "docker.company.example:2375" }, "0.0.0.0"), false);
  for (const host of ["192.168.1.5:2375", "[fd00::1]:2375", "build-server:2375", "localhost"]) assert.equal(refused({ host, ...browser }, "0.0.0.0"), false, host);
  assert.match(openWarning("0.0.0.0"), /no password/);
  assert.equal(openWarning("127.0.0.1"), undefined);
});

test("the check covers raw streams, and lets containers use any name", async t => {
  const server = http.createServer((req, res) => res.end("ok"));
  server.on("upgrade", (req, socket) => socket.end("HTTP/1.1 101 OK\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"));
  guard(server, "127.0.0.1").listen(0, "127.0.0.1");
  const gate = net.createServer(socket => server.emit("connection", socket)).listen(0, "127.0.0.1");
  await Promise.all([once(server, "listening"), once(gate, "listening")]);
  t.after(() => { server.close(); server.closeAllConnections(); gate.close(); });
  const status = (port, headers) => new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, headers: { ...headers }, agent: false }, res => { res.resume(); resolve(res.statusCode); });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); }).on("error", reject);
  });
  const own = server.address().port, upgrade = { Connection: "Upgrade", Upgrade: "tcp" };
  assert.equal(await status(own), 200);
  assert.equal(await status(own, { Host: "evil.example" }), 403);
  assert.equal(await status(own, upgrade), 101);
  assert.equal(await status(own, { ...upgrade, Origin: "http://evil.example" }), 403);
  assert.equal(await status(gate.address().port, { Host: "docker" }), 200);
  assert.equal(await status(gate.address().port, { Host: "docker", Origin: "http://evil.example" }), 403);
});
