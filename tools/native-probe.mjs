// Tests that restore their own VM through the API, at the same time.
// Usage: SNAPSHOT=DIR node --test tools/native-probe.mjs
// The snapshot needs Docker and the tinydock-probe:1 image.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { restore } from "../lib/index.mjs";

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
    await assert.rejects(vm.endpoint("other", 80), /No container named other/);
  });
});
