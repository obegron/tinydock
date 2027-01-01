import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { publishedPort } from "../lib/endpoint.mjs";

test("the port of a container, or why there is none", async t => {
  const State = { Running: true }, Ports = { "80/tcp": [{ HostPort: "8080" }], "81/tcp": null };
  const containers = { web: { State, NetworkSettings: { Ports } }, host: { State, HostConfig: { NetworkMode: "host" } }, old: { State: { Running: false }, NetworkSettings: { Ports: {} } } };
  const docker = http.createServer((req, res) => { const found = containers[req.url.split("/")[2]]; res.writeHead(found ? 200 : 404).end(JSON.stringify(found ?? {})); }).listen(0, "127.0.0.1");
  await once(docker, "listening");
  t.after(() => { docker.close(); docker.closeAllConnections(); });
  const ask = (...args) => publishedPort(docker.address().port, ...args);
  assert.equal(await ask("web", 80), 8080);
  assert.equal(await ask("host", 5432), 5432);
  await assert.rejects(ask("web", 81), /does not publish port 81.*-p 81/);
  await assert.rejects(ask("old", 80), /old is not running/);
  await assert.rejects(ask("gone", 80), /no container gone/);
  for (const wrong of [["", 80], ["web", 0], ["web", "80"]]) await assert.rejects(ask(...wrong), TypeError);
});
