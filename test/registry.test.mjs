import test from "node:test";
import assert from "node:assert/strict";
import { choose } from "../lib/registry.mjs";

const vm = (name, port) => ({ name, dockerHost: port && `tcp://127.0.0.1:${port}`, vms: [{ state: "ready" }] });

delete process.env.DOCKER_HOST; // of whoever runs the tests

test("a command is never for a VM that was not meant", () => {
  const first = vm("first", 2375), both = [first, vm("second", 2376)];
  assert.equal(choose([first], undefined, undefined).entry, first);
  assert.equal(choose(both, undefined, "tcp://localhost:2376/").entry.name, "second");
  assert.throws(() => choose([first], undefined, "tcp://127.0.0.1:9999"), /no VM that runs has this address.*first.*--vm/);
  assert.equal(choose([first], "first", "tcp://127.0.0.1:9999").entry, first);
  assert.throws(() => choose(both, undefined, undefined), /several are running/);
  // Docker of this computer or of a server: this says nothing about tinydock.
  for (const host of ["unix:///run/user/1000/docker.sock", "tcp://build.example:2375"]) assert.equal(choose([first], undefined, host).entry, first);
  assert.throws(() => choose([], undefined, "tcp://127.0.0.1:9999"), /no VM is running/);
});
