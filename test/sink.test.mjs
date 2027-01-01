import assert from "node:assert/strict";
import { fork } from "node:child_process";
import test from "node:test";
import { networkRules, Sink } from "../lib/relay.mjs";
import { sinkHosts, sinkJson, sinkText, sinkTo } from "../lib/sink.mjs";

test("the sink answers and records every connection, and none leaves the process", { timeout: 20000 }, async () => {
  const child = fork(new URL("./fixtures/sink-client.cjs", import.meta.url), { execArgv: [] }), sink = new Sink("");
  const results = await new Promise((resolve, reject) => {
    child.on("message", ({ type, entry, results }) => { if (type === "sink") sink.add(entry); if (results) resolve(results); });
    child.on("exit", code => reject(new Error(`ended with ${code}`)));
  });
  assert.deepEqual(results, { own: "ECONNREFUSED", dns: "8.8.8.8 198.18.0.1", again: "1.1.1.1 198.18.0.1", http: "200 ok", post: "200 ok", https: "200 ok", address: "200 ok", untrusted: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    raw: "", pieces: results.pieces, silent: "", slow: "HTTP/1.1 200 OK", mail: results.mail, local: "200 ok", path: "tinydock sink: no such address" });
  assert.match(results.pieces, /^HTTP\/1\.1 200 OK/);
  assert.match(results.mail, /^220 .*\r\n250-.*\r\n.*250 .*\r\n250 ok\r\n354 .*\r\n250 ok\r\n221 bye\r\n$/s);

  const entries = sink.since(), of = protocol => entries.filter(entry => entry.protocol === protocol).map(entry => JSON.parse(sinkJson(entry)));
  assert.deepEqual(of("dns").map(({ host, address, query }) => `${host} ${address} ${query}`), ["api.example.com 8.8.8.8 A", "api.example.com 1.1.1.1 A"]);
  assert.deepEqual(of("http").map(({ method, host, port, path, bytes }) => `${method} ${host}:${port}${path} ${bytes}`), ["GET api.example.com:80/a?b=1 0", "POST 203.0.113.9:8080/up 300000", "GET x:80/ 0", "GET y:81/slow 0", "GET 127.0.0.1:1/host 0"]);
  assert.deepEqual(of("https").map(({ host, path, data }) => `${host}${path} ${data}`), ["api.example.com/secret token=1", "203.0.113.9/ undefined"]);
  assert.deepEqual(of("tls").map(({ host, note }) => `${host} ${note}`), ["api.example.com hangs up before it is encrypted: it does not trust the certificate of the sink, or ran out of time"]);
  assert.deepEqual(of("tcp").map(({ port, data, note }) => `${port} ${data ?? note}`), ["9999 hello raw\n", "22 sends nothing"]);
  assert.deepEqual(of("udp").map(({ address, port, data }) => `${address}:${port} ${data}`), ["192.0.2.10:5514 one two"]);
  assert.match(of("smtp")[0].data, /Subject: hi/);
  assert.deepEqual(sink.since(entries.at(-1).id), []);
});

test("what the sink has is shown in a line, or whole", () => {
  const entry = { id: 1, time: 0, protocol: "https", host: "a.example", address: "198.18.0.1", port: 443, method: "POST", path: "/x", headers: ["Host", "a.example", "X", "\x1b[31m"], bytes: 3, data: Buffer.from("k=1").toString("base64") };
  assert.equal(sinkText(entry).slice(10), "https  POST https://a.example/x  3 bytes");
  // A name from the VM cannot talk to the terminal.
  const dns = { ...entry, protocol: "dns", method: undefined, host: "a\x1b]0;title\x07.example", query: "A", data: "" };
  assert.equal(sinkText(dns).slice(10), "dns    a.]0;title..example A");
  assert.doesNotMatch(sinkHosts([dns]), /[\x1b\x07]/);
  assert.equal(sinkText(entry, true).split("\n").slice(1).join("|"), "    Host: a.example|    X: .[31m|    k=1");
  const binary = { id: 2, time: 0, protocol: "tcp", host: "1.2.3.4", port: 9, bytes: 2, data: Buffer.from([0, 255]).toString("base64") };
  assert.equal(sinkText(binary).slice(10), "tcp    1.2.3.4:9  2 bytes");
  assert.equal(JSON.parse(sinkJson(binary)).base64, "AP8=");
  const sent = ["pay.example.com", "PAY.example.com", "example.com", "payXexample.com", "1.2.3.4"].map(host => ({ host })), to = (...hosts) => sinkTo(sent, hosts).map(({ host }) => host);
  assert.deepEqual(to("pay.example.com"), ["pay.example.com", "PAY.example.com"]);
  assert.deepEqual(to("*.Example.com", "1.2.3.4"), ["pay.example.com", "PAY.example.com", "1.2.3.4"]);
  assert.equal(sinkHosts([{ protocol: "dns", host: "a.example", bytes: 30 }, entry, binary, entry]), "a.example  1 dns, 2 https  6 bytes\n1.2.3.4    1 tcp  2 bytes");
});

test("the sink cannot be combined, and forgets the oldest first", () => {
  assert.deepEqual(networkRules("sink"), { TINYDOCK_SINK: "1" });
  assert.throws(() => networkRules("sink,example.com"), /cannot be combined/);
  assert.throws(() => networkRules("sync"), /public, lan, none, silent or sink/);
  const sink = new Sink("");
  for (let id = 1; id <= 20005; id++) sink.add({ id, data: "" });
  assert.equal(sink.since()[0].id, 6);
});
