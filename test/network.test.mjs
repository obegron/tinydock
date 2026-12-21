import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { dockerClient } from "../lib/docker-proxy.mjs";
import { closeRelayConnections } from "../lib/snapshot/network.mjs";

test("saving checks the relay peer in the guest socket table", { skip: process.platform === "win32" }, async () => {
  function guest(netstat) {
    return { run(script) {
      const result = spawnSync("sh", ["-c", `netstat() { ${netstat}; }
usleep() { :; }
${script}`], { encoding: "utf8" });
      if (result.error) throw result.error;
      return { rc: result.status, output: result.stdout + result.stderr };
    } };
  }
  const socket = peer => `echo 'tcp 0 0 10.0.2.15:2375 ${peer}:30000 ESTABLISHED'`;
  await closeRelayConnections(guest(socket("110.0.2.2")), 1, {});
  await closeRelayConnections(guest(socket("10.0.2.2")), 1, { GATEWAY_IP: "10.0.2.15" });
  await assert.rejects(closeRelayConnections(guest(socket("::ffff:10.0.2.2")), 1, {}),
    /still open[\s\S]*10\.0\.2\.2:30000/);
  await assert.rejects(closeRelayConnections(guest(socket("192.168.1.1")), 1, { GATEWAY_IP: "192.168.1.1" }),
    /still open[\s\S]*192\.168\.1\.1:30000/);
  await closeRelayConnections(guest(`[ "$left" = 1 ] || ${socket("10.0.2.2")}`), 2, {});
  await assert.rejects(closeRelayConnections(guest("return 1"), 1, {}), /Cannot inspect/);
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
