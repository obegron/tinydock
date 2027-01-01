import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Relay } from "../lib/relay.mjs";

test("the network rules change while the relay runs, and what they do not allow is cut", { timeout: 20000 }, async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-network-")), file = path.join(folder, "mock.json"), scripts = [];
  const vm = { run: async script => { scripts.push(script); return { rc: 0, output: "" }; } }, relay = new Relay();
  relay.child = fork(new URL("./fixtures/network-client.cjs", import.meta.url), { execArgv: [] });
  relay.child.on("message", message => relay.hear(message));
  const messages = on(relay.child, "message");
  const say = async (text, field = "done") => { relay.child.send(text); for (;;) { const [message] = (await messages.next()).value; if (field in message) return message; } };
  const ask = async () => { const { allows, asks } = await say("ask", "allows"); return [...allows, ...asks].map(Number).join(""); };
  const actions = relay.actions(vm);
  try {
    await say("learn");
    assert.equal(await ask(), "111011", "no limits, but the programs on this computer have their servers for themselves");
    await say("open");
    assert.throws(() => actions.sink({}), /no fake internet/);

    // The address that a name had before the rule came is known.
    assert.deepEqual(await actions.network({ rules: "pypi.org" }), { network: "pypi.org", mock: undefined, closed: 1 });
    assert.equal((await say("still", "destroyed")).destroyed, true);
    assert.equal(await ask(), "100010");
    await assert.rejects(actions.network({ rules: "pubilc" }), /Did you mean public/);
    assert.equal((await actions.network({})).network, "pypi.org", "a mistake changes nothing");

    // Silence: only the first packet to what is not allowed is lost, and other names have an address.
    assert.deepEqual(await say("hear", "heard"), { heard: [true, true, true, true], known: false });
    await actions.network({ rules: "pypi.org,silent" });
    assert.deepEqual(await say("hear", "heard"), { heard: [true, false, true, true], known: true });
    await actions.network({ rules: "pypi.org" });
    assert.deepEqual(await say("hear", "heard"), { heard: [true, true, true, true], known: false });

    fs.writeFileSync(file, '{"other.example":[{"status":500},{"status":200}]}');
    assert.deepEqual(await actions.mock({ file }), { file, network: "pypi.org", rules: [{ key: "other.example", answers: [{ status: 500, delay: 0, fail: undefined }, { status: 200, delay: 0, fail: undefined }] }] });
    assert.equal(await ask(), "100011");
    assert.equal(scripts.length, 1, "the VM trusts the certificates");
    await relay.afterReset(vm);
    assert.equal(scripts.length, 2, "also after going back to a checkpoint from before");

    fs.writeFileSync(file, '{"*":{"status":404}}');
    await assert.rejects(actions.mock({ file }), /answers for every host/);
    await actions.network({ rules: "sink" });
    assert.equal(await ask(), "111111", "all end here");
    await actions.mock({ file });
    await assert.rejects(actions.network({ rules: "none" }), /answers for every host/);
    await actions.mock({ clear: "1" });
    await actions.network({ rules: "none" });
    assert.equal(await ask(), "000000");
    assert.equal((await actions.network({ clear: "1" })).network, null);
    assert.equal(await ask(), "111011");
    assert.deepEqual((await say("udp", "udp")).udp, ["before"], "a program that had sent before the sink came");
  } finally { relay.child.kill(); fs.rmSync(folder, { recursive: true }); }
});
