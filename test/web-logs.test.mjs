import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

const modules = await Promise.all(["pod", "container"].map(name => import(`../lib/web/${name}.mjs`))).catch(() => {});
const [{ connectPod }, { connectContainer }] = modules ?? [{}, {}];
const skip = !modules && "web dependencies omitted";
class Page extends EventEmitter {
  readyState = 1; bufferedAmount = 0; got = "";
  send(data) { this.got += data; }
  close() { if (this.readyState === 1) { this.readyState = 3; this.emit("close"); } }
}

test("the logs of a pod end with the page, also when it closes early", { skip, timeout: 10000 }, async () => {
  for (const wait of [5, 30, 60]) {
    const logs = Object.assign(new PassThrough(), { statusCode: 200 }), page = new Page();
    let asked = 0;
    const done = connectPod(page, { api: async () => { await sleep(20); return { spec: { containers: [{ name: "c" }] } }; }, request: async () => { asked++; await sleep(20); return logs; } }, "logs", "default/x");
    await sleep(wait);
    page.close();
    await done;
    assert.ok(!asked || logs.destroyed, `closed after ${wait} ms`);
  }
});

test("the logs of a container come as they are, with no limit for silence", { skip, timeout: 10000 }, async t => {
  const daemon = http.createServer((req, res) => {
    if (req.url.endsWith("/json")) return res.end(JSON.stringify({ Config: { Tty: req.url.includes("aa") } }));
    if (req.url.includes("bb")) return res.end(Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, 5]), Buffer.from("hello")]));
    res.write("hello");
    res.on("close", () => daemon.emit("left"));
  }).listen(0, "127.0.0.1");
  await once(daemon, "listening");
  t.after(() => { daemon.close(); daemon.closeAllConnections(); });
  const fetched = [], real = globalThis.fetch;
  globalThis.fetch = (url, ...rest) => { fetched.push(String(url)); return real(url, ...rest); };
  t.after(() => { globalThis.fetch = real; });
  const open = new Page(), ended = new Page();
  await connectContainer(ended, daemon.address().port, "logs", "bb");
  assert.equal(ended.got, "hello");
  const done = connectContainer(open, daemon.address().port, "logs", "aa").catch(() => {});
  while (!open.got) await sleep(5);
  const left = once(daemon, "left");
  open.close();
  await Promise.all([done, left]);
  assert.ok(fetched.every(url => url.endsWith("/json")), "fetch() gives up after 5 minutes of silence");
});
