import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { peerNetwork } from "../lib/cluster/ipv6.mjs";
import { RELAY_PROFILE } from "../lib/relay.mjs";

test("only an explicit cluster request enables peers, with a capable relay", () => {
  assert.equal(peerNetwork(undefined, 2), undefined);
  assert.ok(Object.hasOwn(RELAY_PROFILE, "IPV6_PEERS"));
  assert.equal(RELAY_PROFILE.IPV6_PEERS, undefined);
  assert.throws(() => peerNetwork("ping", 2, () => { throw Error(); }), /RootlessRelay/);
  for (const bad of ["", "*", "tcp/0", "udp/65536", "tcp/179,", "179", "tcp/2375", "udp/7946", "tcp/20000", "tcp/1279"]) {
    assert.throws(() => peerNetwork(bad, 2, () => {}), /reserved|use ping/, bad);
  }
});

test("stable node addresses, distinct credentials on every start, explicit grants", () => {
  const first = peerNetwork("tcp/179,udp/5000", 8, () => {});
  const second = peerNetwork("ping", 8, () => {});
  const { peers, ports } = JSON.parse(first.manifest);
  assert.deepEqual(ports, ["tcp/179", "udp/5000"]);
  assert.deepEqual(JSON.parse(second.manifest).ports, []);
  assert.equal(new Set(peers.map(p => p.token)).size, 8);
  for (const [i, peer] of peers.entries()) {
    assert.equal(peer.mac, "02:00:00:00:77:0" + (i + 1));
    assert.ok(first.setup(i).includes(peer.address + "/64"));
    assert.equal(first.setup(i), second.setup(i));
    assert.equal(first.url("/", i), "/" + peer.token);
    assert.notEqual(first.url("/", i), second.url("/", i));
  }
});

test("cluster CLI refuses management grants before starting a VM", () => {
  const cli = fileURLToPath(new URL("../bin/tinydock.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "cluster", "--ipv6-peers", "tcp/2375"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--ipv6-peers: port 2375 is reserved/);
});
