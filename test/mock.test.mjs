import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readMocks, mocksText } from "../lib/mock.mjs";
import { trustInContainer } from "../lib/relay.mjs";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-mock-")), file = path.join(folder, "mock.json");
test.after(() => fs.rmSync(folder, { recursive: true }));
const read = value => { fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); return readMocks(file); };

test("the fake internet gives the answers of a file", { timeout: 20000 }, async () => {
  fs.writeFileSync(path.join(folder, "paid.json"), '{"paid":true}');
  const rules = read({
    "GET https://api.example.com/users/*": { json: [1], headers: { "X-A": ["1", "2"] } },
    "POST https://api.example.com/charge": [{ status: 503 }, { status: 201, file: "paid.json" }],
    "http://api.example.com/find?q=a*": { text: "found" },
    "http://api.example.com/find": "all",
    "slow.example.com": { delay: "300ms", text: "at last" },
    "down.example.com": { fail: "reset" },
    "hang.example.com": { fail: "hang" },
    "ports.example.com:8080/x": { status: 204 },
    "pay.example.com": [{ status: 503, same: "Idempotency-Key" }, { status: 201, text: "ch_1", delay: "100ms" }, { status: 201, text: "ch_2" }, { match: "order-9", status: 402 }],
    "*": { status: 404, json: { error: "none" } },
  });
  const child = fork(new URL("./fixtures/mock-client.cjs", import.meta.url), { execArgv: [] });
  const entries = new Map(), results = await new Promise((resolve, reject) => {
    child.on("message", ({ type, entry, results }) => {
      if (type === "sink-ready") child.send({ type: "sink-rules", id: "1", rules });
      if (type === "sink") entries.set(entry.id, entry);
      if (results) resolve(results);
    });
    child.on("exit", code => reject(new Error(`ended with ${code}`)));
  });
  const { slowMs, ...rest } = results;
  assert.deepEqual(rest, { users: "200 application/json 1, 2 [1]", other: '404 application/json - {"error":"none"}', plain: '404 application/json - {"error":"none"}', first: "503 - - ", second: '201 application/json - {"paid":true}', third: '201 application/json - {"paid":true}',
    query: "200 text/plain; charset=utf-8 - found", all: "200 text/plain; charset=utf-8 - all", slow: "200 text/plain; charset=utf-8 - at last", down: "ECONNRESET", hang: "no answer", port: "204 - - ", keys: "503 201 ch_1 201 ch_1 201 ch_2 402 201 ch_2", gone: "no answer", wrongPort: '404 application/json - {"error":"none"}' });
  assert.ok(slowMs >= 290, `${slowMs} ms`);
  const [users] = entries.values();
  assert.equal(users.mock, "GET https://api.example.com/users/*");
  assert.equal(users.status, 200);
  const pay = [...entries.values()].filter(({ host }) => host === "pay.example.com");
  assert.deepEqual(pay.map(({ status, again }) => `${status}${again ? " again" : ""}`), ["503", "201", "201 again", "201", "402", "201"]);
  const last = [...entries.values()].filter(({ host }) => host === "slow.example.com").at(-1);
  assert.match(last.note, /^hangs up after 0\.\d s, before an answer$/);
  assert.equal(last.status, undefined);
});

test("mistakes in the file are said with their address", () => {
  assert.throws(() => read("{"), /is not valid JSON/);
  assert.throws(() => read([]), /must be an object/);
  for (const [value, message] of [[{ stauts: 1 }, /"a\.example" has stauts, which is none of .*Did you mean status/], [{ status: 99 }, /200 to 599/], [{ json: 1, text: "" }, /only one of/], [{ delay: "soon" }, /500ms/], [{ fail: "x" }, /"reset"/],
    [{ headers: { "a b": "1" } }, /header a b/], [{ file: "none.json" }, /cannot read none\.json: ENOENT/], [[], /has no answer/], [5, /needs an answer/], [{ match: "" }, /text in the request/], [{ same: "a b" }, /name of a header/], [{ delay: { toString: null } }, /needs a delay/]]) assert.throws(() => read({ "a.example": value }), message);
  assert.throws(() => read({ "get a b c": {} }), /is not an address/);
  assert.throws(() => readMocks(path.join(folder, "gone.json")), /cannot read .*ENOENT/);
  assert.equal(mocksText(read({ "a.example": [{ status: 500 }, { delay: "2s" }, { fail: "hang" }] })), "a.example  500, then after 2 s 200, then no answer");
});

test("containers trust the fake internet, unless they have their own", () => {
  const config = { Env: ["SSL_CERT_FILE=/mine"], HostConfig: { Binds: ["/a:/b"] } };
  trustInContainer(config);
  assert.deepEqual(config.HostConfig.Binds, ["/a:/b", "/etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro"]);
  assert.ok(config.Env.includes("NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt"));
  assert.equal(config.Env.filter(one => one.startsWith("SSL_CERT_FILE")).length, 1);
  const own = { HostConfig: { Mounts: [{ Target: "/etc/ssl/certs" }] } };
  trustInContainer(own);
  assert.deepEqual(own, { HostConfig: { Mounts: [{ Target: "/etc/ssl/certs" }] } });
});

test("with the real internet for others, only hosts of the file end here", { timeout: 20000 }, async () => {
  const mocks = { "GET http://api.example/a": "mine", "203.0.113.7": "address" };
  assert.throws(() => { read({ ...mocks, "*": { status: 404 } }); readMocks(file, { some: true }); }, /"\*" answers for every host/);
  read(mocks);
  const child = fork(new URL("./fixtures/mock-some-client.cjs", import.meta.url), { execArgv: [] }), entries = new Map();
  const results = await new Promise((resolve, reject) => {
    child.on("message", ({ type, entry, results }) => {
      if (type === "sink-ready") child.send({ type: "sink-rules", id: "1", rules: readMocks(file, { some: true }) });
      if (type === "sink") entries.set(entry.id, entry);
      if (results) resolve(results);
    });
    child.on("exit", code => reject(new Error(`ended with ${code}`)));
  });
  assert.deepEqual(results, { real: "200 real", dns: "real answer", address: "198.18.0.1", mock: "200 mine", missing: "404 tinydock: the --mock file has no answer for this", literal: "200 address",
    allows: [true, true, false], asks: [true, false, true] });
  assert.deepEqual([...entries.values()].map(({ protocol, host, status }) => `${protocol} ${host} ${status ?? ""}`), ["dns api.example ", "http api.example 200", "http api.example 404", "http 203.0.113.7 200"]);
});
