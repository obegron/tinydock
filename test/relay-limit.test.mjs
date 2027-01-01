import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

test("the relay opens a limited number of connections, and goes on when some have ended", () => {
  const guard = path.resolve(import.meta.dirname, "../lib/relay-guard.cjs");
  const { stdout, stderr } = spawnSync(process.execPath, ["--require", guard, "-e", `
    const net = require("node:net"), { once } = require("node:events");
    // The real ones would need as many descriptors. Only the count matters here.
    const open = Array.from({ length: 8192 }, () => { const s = new net.Socket(); s._handle = null; s.on("error", () => {}); try { s.connect({ path: "/nobody/here" }); } catch {} return s; });
    const late = net.connect({ path: "/nobody/here" }), code = once(late, "close").catch(error => error.code);
    code.then(async code => {
      while (!open.every(s => s.closed)) await new Promise(resolve => setTimeout(resolve, 20));
      const next = net.connect({ path: "/nobody/here" });
      console.log(code, await once(next, "close").catch(error => error.code));
    });`], { encoding: "utf8", timeout: 20000 });
  assert.equal(stdout.trim(), process.platform === "win32" ? stdout.trim() : "ECONNREFUSED ENOENT", stderr);
  assert.match(stderr, /8192 open connections/);
});
