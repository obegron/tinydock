import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { dockerClient } from "../lib/docker-proxy.mjs";
import { closeRelayConnections } from "../lib/snapshot/network.mjs";

test("saving waits for guest connections to the relay to close", async () => {
  const scripts = [];
  await closeRelayConnections({ run: async script => { scripts.push(script); return { rc: 0, output: "" }; } });
  assert.match(scripts[0], /10\\\.0\\\.2\\\.2/);
  await assert.rejects(closeRelayConnections({
    run: async () => ({ rc: 1, output: "tcp 0 0 ::ffff:10.0.2.15:2375 ::ffff:10.0.2.2:30000 ESTABLISHED\n" }),
  }), /still open[\s\S]*10\.0\.2\.2:30000/);
});

test("the Docker client uses the caller's agent, so destroying it closes the connection", async t => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => res.end(JSON.stringify({ method: req.method, url: req.url, body })));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const agent = new http.Agent({ keepAlive: true });
  const docker = dockerClient(server.address().port, agent);
  const got = await docker("POST", "/images/x/tag?repo=a", { a: 1 });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json, { method: "POST", url: "/images/x/tag?repo=a", body: '{"a":1}' });
  const [socket] = Object.values(agent.freeSockets).flat();
  assert.ok(socket, "the agent keeps the connection open");
  agent.destroy();
  await once(socket, "close");
  await assert.rejects(docker("GET", "/", undefined, AbortSignal.abort()), /abort/i);
});
