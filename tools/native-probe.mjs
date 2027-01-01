// Tests that restore their own VM through the API, at the same time.
// Usage: SNAPSHOT=DIR node --test tools/native-probe.mjs
// The snapshot needs Docker and the tinydock-probe:1 image.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { fixture, restore } from "../lib/index.mjs";

const read = (host, port) => text(connect(port, host));

describe("one VM per test", { concurrency: true }, () => {
  for (const name of ["ada", "grace"]) test(name, async t => {
    const vm = await restore(process.env.SNAPSHOT, { autoForward: false });
    t.after(() => vm.close());
    // The same name and VM port in both VMs.
    await vm.exec(`docker run -d --name web -p 8080:80 tinydock-probe:1 \
      /bin/busybox nc -lk -p 80 -e /bin/busybox echo ${name}`);
    const { host, port } = await vm.endpoint("web", 80);
    assert.deepEqual(await vm.endpoint("web", 80), { host, port });
    let reply = "";
    for (let i = 0; i < 50 && !reply; i++) {
      reply = await read(host, port).catch(() => "");
      if (!reply) await setTimeout(100);
    }
    assert.equal(reply, name + "\n");
    await assert.rejects(vm.endpoint("web", 81), /does not publish port 81/);
    await assert.rejects(vm.endpoint("other", 80), /there is no container other/);
  });
});

test("a fixture is built once, and again after a change", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = message => { if (/^Building|again$/.test(message)) builds++; };
  let builds = 0;
  const read = async exec => {
    const vm = await fixture(dir, { docker: false, exec, log }).restore();
    try { return (await vm.exec("cat /tmp/word; echo changed >/tmp/word")).trim(); }
    finally { await vm.close(); }
  };
  // Two users at once, and one later.
  assert.deepEqual(await Promise.all([read("echo one >/tmp/word"), read("echo one >/tmp/word")]), ["one", "one"]);
  assert.equal(await read("echo one >/tmp/word"), "one");
  assert.equal(builds, 1);
  assert.equal(await read("echo two >/tmp/word"), "two");
  assert.equal(builds, 2);
  assert.equal(fs.readdirSync(dir).filter(name => /^[a-f0-9]{16}$/.test(name)).length, 2, "another process could still use the first one");
  await assert.rejects(read("exit 3"), { exitCode: 3 });
  assert.equal(await read("echo two >/tmp/word"), "two");
});
