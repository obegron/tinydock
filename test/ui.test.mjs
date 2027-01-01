import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { forgetMachine, machines, rememberMachine, moreOf } from "../lib/machines.mjs";
import { register } from "../lib/registry.mjs";
import { pageToken } from "../lib/ui/cli.mjs";
import { againArgs, proof, startArgs, startUI } from "../lib/ui/server.mjs";

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-ui-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  return dir;
}
async function page(t, options = {}) {
  const ui = await startUI({ snapshots: async () => [], ...options });
  t.after(() => ui.close());
  const { origin, hash } = new URL(ui.url), token = hash.slice(1);
  const call = async (action, body, headers = { Authorization: "Bearer " + token }) => {
    const response = await fetch(`${origin}/api/${action}`, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
    return { status: response.status, ...await response.json().catch(() => ({})) };
  };
  return { origin, token, call };
}

test("the page needs its key and its own address", async t => {
  home(t);
  const { origin, token, call } = await page(t);
  for (const file of ["/", "/ui.js", "/ui.css", "/style.css", "/icon.svg"]) {
    const response = await fetch(origin + file);
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get("content-security-policy"), /default-src 'self'.*frame-ancestors 'none'/);
  }
  assert.equal((await fetch(origin + "/server.mjs")).status, 404);
  assert.equal((await call("state")).status, 200);
  assert.equal((await call("state", undefined, {})).status, 401);
  assert.equal((await call("stop", { name: "x" }, { Authorization: "Bearer " + "0".repeat(48) })).status, 401);
  assert.equal((await call("state", undefined, { Authorization: "Bearer " + token, Origin: "http://example.org" })).status, 401);
  assert.equal((await call("constructor", {})).status, 404);
  const foreign = await new Promise((resolve, reject) => http.get(origin + "/api/state", { headers: { Host: "evil.example", Authorization: "Bearer " + token } }, res => resolve(res.statusCode)).on("error", reject));
  assert.equal(foreign, 403);
  // Its path is not a valid address. Nothing ends because of it.
  const odd = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: new URL(origin).port, path: "//", agent: false }, res => resolve(res.statusCode)).on("error", reject));
  assert.equal(odd, 409);
  // Another tinydock ui can ask who is there, and does not learn the key.
  const hello = await call("hello?q=abc", undefined, {});
  assert.equal(hello.proof, proof(token, "abc"));
  assert.ok(!JSON.stringify(hello).includes(token));
});

test("the key stays the same until a new one is asked for", t => {
  const file = path.join(home(t), ".tinydock", "ui-token"), token = pageToken(false, file);
  assert.equal(pageToken(false, file), token);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.notEqual(pageToken(true, file), token);
});

test("what the form says cannot become another option", () => {
  const disk = path.resolve("/data/x.img");
  assert.deepEqual(startArgs({ kind: "docker", name: "lab", mem: "2g", disk, network: "public", port: 2376, jit: false }),
    ["--name=lab", "--mem=2048", `--disk=${disk}`, "--network=public", "--no-jit", "--port=2376"]);
  assert.deepEqual(startArgs({ kind: "k3s", name: "k", nodes: 3, port: 1 }), ["cluster", "--type=k3s", "--name=k", "--nodes=3", "--port=1"]);
  assert.deepEqual(startArgs({ kind: "linux", name: "l", port: 1 }), ["--no-docker", "--name=l"]);
  for (const wrong of [{ kind: "constructor" }, { name: "--bind=0.0.0.0" }, { mem: "x" }, { mem: "100g" }, { disk: "relative" }, { share: "--app" }, { network: "publc" }, { kind: "cluster", nodes: 99 }, { disk: disk + "\n" }]) {
    assert.throws(() => startArgs({ kind: "docker", name: "a", ...wrong }), undefined, JSON.stringify(wrong));
  }
});

test("a start shows its progress, and one that failed stays with the reason", async t => {
  const dir = home(t), starts = [];
  const start = (args, name, { onSay, env }) => {
    const end = Promise.withResolvers();
    starts.push({ args, name, env, onSay, end: end.resolve });
    return Object.assign(end.promise, { cancel: () => end.resolve({ code: 130 }) });
  };
  const { call } = await page(t, { start });
  const until = async done => { for (;;) { const state = await call("state"); if (done(state)) return state; await new Promise(resolve => setTimeout(resolve, 20)); } };
  const made = await call("create", { kind: "docker", keep: true });
  assert.equal(made.name, "docker");
  assert.ok(starts[0].args.includes(`--disk=${path.join(dir, ".tinydock", "disks", "docker.img")}`));
  assert.equal(starts[0].env.TINYDOCK_BY, "ui");
  starts[0].onSay("downloading");
  assert.equal((await call("state")).starting[0].message, "downloading");
  // The next one gets another name and port.
  await call("create", { kind: "docker" });
  assert.equal(starts[1].name, "docker-2");
  assert.notEqual(starts[1].args.at(-1), starts[0].args.at(-1));
  assert.match((await call("create", { kind: "docker", name: "docker" })).message, /already a machine/);
  starts[0].onSay("no space left");
  starts[0].end({ code: 1, log: "x" });
  const failed = (await until(({ starting }) => starting.some(({ error }) => error))).starting.find(({ error }) => error);
  assert.equal(failed.error, "no space left");
  await call("dismiss", { id: failed.id });
  await call("dismiss", { id: 2 });
  await until(({ starting }) => !starting.length);
});

test("a copy whose ports are in use gets the next address", { skip: process.platform === "darwin" }, async t => {
  home(t);
  const starts = [], snapshot = { dir: path.resolve("/snaps/app"), docker: true, works: true };
  const start = async (args, name, { onSay }) => {
    starts.push(args);
    if (starts.length === 1) onSay("port 80 on this computer is in use. Use --bind 127.0.0.2");
    return { code: starts.length === 1 ? 1 : 0 };
  };
  const { call } = await page(t, { start, snapshots: async () => [snapshot, { dir: "old", docker: true, works: false, needs: ["emulator 1"] }] });
  await call("copy", { dir: snapshot.dir });
  while (starts.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(starts.map(args => args.at(-1)), ["--bind=127.0.0.1", "--bind=127.0.0.2"]);
  assert.match((await call("copy", { dir: "/etc" })).message, /not in the list/);
  assert.match((await call("copy", { dir: "old" })).message, /needs emulator 1/);
});

test("actions reach the machine that was shown, not another with its name", async t => {
  home(t);
  const seen = [];
  const entry = await register({ name: "lab", info: () => ({ type: "vm", started: 1, vms: [{ state: "ready", mem: 512 }] }), session() {}, actions: { checkpoint: async () => { seen.push("checkpoint"); }, stop: async () => { seen.push("stop"); }, web: () => ({ url: "http://x" }) } });
  t.after(() => entry.close());
  const { call } = await page(t);
  let [machine] = (await call("state")).running;
  assert.equal(machine.by, "program");
  assert.equal(machine.checkpoint, undefined);
  assert.equal(machine.socket, undefined);
  await call("checkpoint", { name: "lab", pid: process.pid });
  assert.equal((await call("open", { name: "lab", pid: process.pid })).url, "http://x");
  assert.match((await call("stop", { name: "lab", pid: 1 })).message, /not running any more/);
  await call("stop", { name: "lab", pid: process.pid });
  assert.deepEqual(seen, ["checkpoint", "stop"]);
  [machine] = (await call("state")).running;
  assert.ok(machine.checkpoint);
  assert.equal(machine.stopping, true);
});

test("a cluster starts again with its IPv6 peers", () => {
  const cluster = { type: "docker", disk: path.resolve("/data"), nodes: 2, mem: 1024, network: "none", ipv6Peers: "tcp/179,udp/5000" };
  assert.ok(againArgs(cluster, { name: "bgp", port: 2375 }).includes("--ipv6-peers=tcp/179,udp/5000"));
  assert.ok(!againArgs({ ...cluster, ipv6Peers: undefined }, { name: "bgp", port: 2375 }).some(arg => /ipv6/.test(arg)));
  // A single VM has no such option.
  assert.ok(!againArgs({ ...cluster, type: "vm" }, { name: "bgp", port: 2375 }).some(arg => /ipv6/.test(arg)));
});

test("a machine starts again with the options that the form does not show", () => {
  const given = { mock: "answers.json", "port-range": "30000-30099", "relay-env": ["A=1", "B=2"], "no-autoforward": true, "no-fast-pull": false, dns: undefined, disk: "x", network: "none" };
  const machine = { type: "vm", disk: path.resolve("/data.img"), docker: true, more: JSON.parse(JSON.stringify(moreOf(given))) };
  const args = againArgs(machine, { name: "web", port: 2375 });
  assert.deepEqual(args.slice(args.indexOf("--port=2375") + 1), [`--mock=${path.resolve("answers.json")}`, "--port-range=30000-30099", "--relay-env=A=1", "--relay-env=B=2", "--no-autoforward"]);
  const cluster = againArgs({ type: "k3s", disk: path.resolve("/data"), nodes: 2, more: { "ingress-port": "8081", mock: "/a.json", other: "--x" } }, { name: "web", port: 2375 });
  assert.deepEqual(cluster.slice(-2), ["--mock=/a.json", "--ingress-port=8081"]);
  const large = againArgs({ type: "docker", disk: path.resolve("/data"), nodes: 2, more: moreOf({ dist: "my/build", "disk-size": "512M" }) }, { name: "web", port: 2375 });
  assert.deepEqual(large.slice(-2), [`--dist=${path.resolve("my/build")}`, "--disk-size=512M"]);
  // Each of them is an option of the command line.
  const known = ["main.mjs", "cluster/cli.mjs"].map(file => fs.readFileSync(new URL("../lib/" + file, import.meta.url), "utf8")).join("");
  const all = Object.keys(moreOf(new Proxy({}, { get: () => "x" })));
  for (const name of all) assert.match(known, new RegExp(`\\b"?${name}"?: { type: `), name);
});

test("a machine with a disk can be started again, until its disk is gone", async t => {
  const dir = home(t), disk = path.join(dir, "a.img"), starts = [];
  fs.writeFileSync(disk, "data");
  rememberMachine({ type: "vm", name: "a", disk, mem: 512, network: "none", port: 24999, bind: "127.0.0.1", docker: true });
  const { call } = await page(t, { start: async args => { starts.push(args); return { code: 0 }; } });
  assert.deepEqual((await call("state")).stopped.map(({ name }) => name), ["a"]);
  await call("start", { disk });
  assert.deepEqual(starts[0].filter(arg => !/port/.test(arg)), ["--name=a", "--mem=512", `--disk=${disk}`, "--network=none"]);
  assert.match((await call("start", { disk: "/etc/passwd" })).message, /not in the list/);
  await call("forget", { disk });
  assert.ok(fs.existsSync(disk));
  assert.deepEqual(machines(), []);
  rememberMachine({ type: "vm", name: "a", disk });
  fs.rmSync(disk);
  assert.deepEqual(machines(), []);
  forgetMachine(disk);
});
