import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { startDockerProxy } from "../lib/docker-proxy.mjs";

// `docker run --rm` waits on /containers/ID/wait: headers come at once, the
// body only when the container exits. If the VM connection breaks first,
// the client must get an error, not wait forever.
test("a VM connection that breaks after the headers ends the client's response", { timeout: 15000 }, async t => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.flushHeaders();
    setTimeout(() => req.socket.destroy(), 200);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = await startDockerProxy({ listenPort: 0, listenHost: "127.0.0.1", upstreamPort: upstream.address().port, fastPullEnabled: false });
  t.after(() => { proxy.close(); proxy.closeAllConnections?.(); upstream.close(); upstream.closeAllConnections(); });

  const outcome = await new Promise(resolve => {
    const req = http.request({ host: "127.0.0.1", port: proxy.address().port, method: "POST", path: "/v1.54/containers/x/wait?condition=removed" }, res => {
      assert.equal(res.statusCode, 200);
      res.on("aborted", () => resolve("aborted"));
      res.on("error", () => resolve("error"));
      res.on("end", () => resolve("end"));
      res.resume();
    });
    req.on("error", () => resolve("error"));
    req.end();
  });
  assert.notEqual(outcome, "end");
});
