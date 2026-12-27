import assert from "node:assert/strict";
import { test } from "node:test";
import { findOne } from "../lib/vms.mjs";

test("a container is found by name, id or service", () => {
  const compose = service => ({ "com.docker.compose.service": service }), swarm = service => ({ "com.docker.swarm.service.name": service });
  const all = [{ Id: "aaaa1111", Names: ["/shop-web-1"], State: "exited", Labels: compose("web") }, { Id: "bbbb2222", Names: ["/shop-web-2"], State: "running", Labels: compose("web") },
    { Id: "cccc3333", Names: ["/db"], State: "running", Labels: compose("web") }, { Id: "dddd4444", Names: ["/api.1.x"], State: "running", Labels: swarm("api"), VM: 2 }, { Id: "eeee5555", Names: ["/old-1"], State: "exited", Labels: compose("old") }];
  assert.deepEqual(findOne(all, "web"), { name: "shop-web-2", vm: undefined, others: ["db"] });
  assert.equal(findOne(all, "shop-web-1").name, "shop-web-1");
  assert.equal(findOne(all, "db").name, "db");
  assert.deepEqual(findOne(all, "api"), { name: "api.1.x", vm: 2, others: [] });
  assert.equal(findOne(all, "api.1").name, "api.1.x");
  assert.equal(findOne(all, "dddd").vm, 2);
  assert.equal(findOne(all, "old").name, "old-1");
  assert.equal(findOne(all, "nothing"), undefined);
});
