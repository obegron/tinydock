import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const module = new URL("../lib/proxy-env.mjs", import.meta.url).href;

test("launcher downloads use the proxy from the environment, loopback does not", { skip: typeof http.setGlobalProxyFromEnv !== "function" }, async () => {
  const seen = [];
  const proxy = http.createServer((req, res) => { seen.push(req.url); res.end("via proxy"); });
  const local = http.createServer((req, res) => res.end("direct"));
  for (const server of [proxy, local]) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
  const script = `import { useEnvProxy } from ${JSON.stringify(module)};
    console.log(useEnvProxy());
    console.log(await (await fetch("http://registry.example/v2/")).text());
    console.log(await (await fetch("http://127.0.0.1:${local.address().port}/")).text());`;
  const env = { ...process.env, http_proxy: `http://127.0.0.1:${proxy.address().port}`, NODE_USE_ENV_PROXY: "" };
  delete env.HTTP_PROXY; delete env.HTTPS_PROXY; delete env.NO_PROXY; delete env.no_proxy;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], { env });
  assert.deepEqual(stdout.trim().split("\n"), ["true", "via proxy", "direct"]);
  assert.deepEqual(seen, ["http://registry.example/v2/"]);
  proxy.close(); local.close();
});

test("without proxy variables nothing changes", async () => {
  const { useEnvProxy } = await import(module);
  assert.equal(useEnvProxy({}, () => assert.fail("no message expected")), false);
});
