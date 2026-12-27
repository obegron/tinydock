import test from "node:test";
import assert from "node:assert/strict";
import { portChooser } from "../lib/autoforward.mjs";
import { describeNetwork, networkRules } from "../lib/relay.mjs";

test("ports that a container leaves to Docker are free on this computer", async () => {
  const used = new Set([20001, 20002]);
  const choose = portChooser({ range: [20000, 20005], bind: "127.0.0.1", problem: async port => used.has(port) ? "EADDRINUSE" : null });
  const config = { Image: "i", ExposedPorts: { "80/tcp": {} }, HostConfig: { PublishAllPorts: true, PortBindings: { "53/udp": [{ HostIp: "", HostPort: "" }], "90/tcp": null, "22/tcp": [{ HostIp: "", HostPort: "2222" }] } } };
  await choose(config, async image => image === "i" ? ["443/tcp", "80/tcp"] : []);
  const { PortBindings } = config.HostConfig, port = key => Number(PortBindings[key][0].HostPort);
  assert.equal(port("22/tcp"), 2222);
  assert.deepEqual(["53/udp", "90/tcp", "80/tcp", "443/tcp"].map(port).sort(), [20000, 20003, 20004, 20005]);
  const host = { HostConfig: { NetworkMode: "host", PublishAllPorts: true } };
  await choose(host, async () => ["80/tcp"]);
  assert.equal(host.HostConfig.PortBindings, undefined);
});

test("a network limit is said in words, and a typing mistake is no site", () => {
  assert.equal(describeNetwork("none"), "nothing");
  assert.equal(describeNetwork("silent"), "nothing, and nobody answers");
  assert.equal(describeNetwork("public,silent"), "the internet, not your local network. Others never answer");
  assert.equal(describeNetwork("public"), "the internet, not your local network");
  assert.equal(describeNetwork("lan,public"), "your local network and the internet");
  assert.equal(describeNetwork("pypi.org:443,lan"), "only pypi.org:443 and your local network");
  assert.throws(() => networkRules("publc"), /publc is not public, lan, none, silent or sink\. Did you mean public\?/);
  assert.doesNotThrow(() => networkRules("public:443,*.example.com,192.168.1.2:80"));
});
