import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const module = new URL("../lib/proxy-env.mjs", import.meta.url).href;

test("launcher downloads use the proxy from the environment, loopback does not",
  { skip: typeof http.setGlobalProxyFromEnv !== "function", timeout: 30000 }, async () => {
  // Node 26 sends plain proxy requests for http:// URLs; Node 24 tunnels
  // them with CONNECT. Serve both: a tunnel is handed back to the same
  // server, which then sees the request inside it.
  const seen = [];
  const proxy = http.createServer((req, res) => { seen.push(req.headers.host + req.url.replace(/^http:\/\/[^/]+/, "")); res.end("via proxy"); });
  proxy.on("connect", (req, socket, head) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    proxy.emit("connection", socket);
  });
  const local = http.createServer((req, res) => res.end("direct"));
  try {
    for (const server of [proxy, local]) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
    const script = `import { useEnvProxy } from ${JSON.stringify(module)};
      console.log(useEnvProxy());
      console.log(await (await fetch("http://registry.example/v2/")).text());
      console.log(await (await fetch("http://127.0.0.1:${local.address().port}/")).text());`;
    const env = { ...process.env, http_proxy: `http://127.0.0.1:${proxy.address().port}`, NODE_USE_ENV_PROXY: "" };
    delete env.HTTP_PROXY; delete env.HTTPS_PROXY; delete env.NO_PROXY; delete env.no_proxy;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], { env, timeout: 20000 });
    assert.deepEqual(stdout.trim().split("\n"), ["true", "via proxy", "direct"]);
    assert.deepEqual(seen, ["registry.example/v2/"]);
  } finally {
    for (const server of [proxy, local]) { server.closeAllConnections(); server.close(); }
  }
});

test("without proxy variables nothing changes", async () => {
  const { useEnvProxy } = await import(module);
  assert.equal(useEnvProxy({}, () => assert.fail("no message expected")), false);
});
