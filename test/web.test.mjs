import test from "node:test";
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import http from "node:http";
import { WebSocket } from "ws";

let startWeb;
try {
  ({ startWeb } = await import("../lib/web/server.mjs"));
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}

test("browser console uses a private loopback session and forwards VM bytes and size", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const vm = new EventEmitter();
  vm.write = data => vm.emit("input", data);
  vm.resize = (...size) => vm.emit("resize", ...size);
  const web = await startWeb({ vm, mem: 512, docker: true, shutdown: () => vm.emit("shutdown") });
  t.after(() => web.close());
  const url = new URL(web.url);
  assert.equal(url.hostname, "127.0.0.1");
  const token = url.hash.slice(1);
  const endpoint = `ws://${url.host}/console`;
  for (const [origin, protocol] of [["http://example.org", token], [url.origin, "incorrect"]]) {
    const bad = new WebSocket(endpoint, protocol, { origin });
    await once(bad, "error");
  }
  for (const file of ["", "app.js", "style.css", "xterm.js", "xterm.css", "fit.js", "unicode.js",
    "fonts/regular.woff2", "fonts/bold.woff2"]) {
    const res = await fetch(new URL(file, url));
    assert.equal(res.status, 200, file);
    await res.arrayBuffer();
  }
  assert.equal((await fetch(new URL("server.mjs", url))).status, 404);
  assert.equal((await fetch(new URL("emoji.css", url))).status, 404);
  const sample = Buffer.from("\x1b[38;2;1;2;3m🐳\x1b[0m");
  vm.emit("console", sample);
  const ws = new WebSocket(endpoint, token, { origin: url.origin });
  t.after(() => ws.terminate());
  assert.deepEqual(await once(ws, "message"), [sample, true]);
  const input = once(vm, "input");
  ws.send(sample);
  assert.deepEqual(await input, [sample]);
  const resize = once(vm, "resize");
  ws.send(JSON.stringify({ type: "resize", cols: 92, rows: 31 }));
  assert.deepEqual(await resize, [92, 31]);

  const id = "a".repeat(64);
  const engine = http.createServer((req, res) => {
    if (req.url === `/containers/${id}/json`) return res.end(JSON.stringify({ Config: { Tty: false } }));
    if (req.url.startsWith(`/containers/${id}/logs?`)) {
      res.write(Buffer.from([1, 0, 0]));
      return setTimeout(() => res.end(Buffer.from([0, 0, 0, 0, 2, 65, 66, 2, 0, 0, 0, 0, 0, 0, 1, 67])), 10);
    }
    if (req.url === `/containers/${id}/exec`) {
      assert.equal(req.method, "POST");
      req.resume();
      return res.end(JSON.stringify({ Id: "b".repeat(64) }));
    }
    assert.equal(req.url, "/containers/json?all=1");
    res.end(JSON.stringify([{ Id: id, Names: ["/demo"], State: "running", Image: "alpine", Status: "Up",
      Ports: [{ PublicPort: 8080, PrivatePort: 80, Type: "tcp" }], Labels: { secret: "hidden" } }]));
  });
  engine.on("upgrade", (req, stream) => {
    assert.equal(req.url, `/exec/${"b".repeat(64)}/start`);
    stream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    stream.pipe(stream);
  });
  engine.listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => engine.close());
  vm.info = { docker: "29", ip: "10.0.2.15", data: "tmpfs" };
  let tick = 0;
  vm.run = async () => {
    tick++;
    return { rc: 0, output: `${25 * tick} 0 0 ${75 * tick} 0 0 0 0\n1024\n256\n16 32\n512 42\n512 20` };
  };
  web.setDockerPort(engine.address().port, { bind: "127.0.0.1",
    byContainer: new Map([[id, [{ guestPort: 8080, port: 8080, proto: "tcp" }]]]) });
  ws.send(JSON.stringify({ type: "status", list: true }));
  assert.deepEqual(JSON.parse((await once(ws, "message"))[0]).containers[0].ports, ["8080 → 80/tcp"]);
  ws.send(JSON.stringify({ type: "status", list: true, protocol: 2 }));
  const state = JSON.parse((await once(ws, "message"))[0]);
  assert.equal(state.mem, 512);
  assert.equal(state.version, "29");
  assert.deepEqual(state.containers, [{ id, name: "demo", state: "running", image: "alpine",
    status: "Up", ports: [{ label: "8080 → 80/tcp", href: "http://127.0.0.1:8080/" }] }]);
  assert.equal(state.usage.cpu, 25);
  assert.equal(state.usage.storage, 62 * 1024);
  assert.equal(state.usage.memory, 768 * 1024);
  const logs = new WebSocket(`ws://${url.host}/logs/${id}`, token, { origin: url.origin });
  let collected = "";
  logs.on("message", data => { collected += data; });
  await once(logs, "close");
  assert.equal(collected, "ABC");
  const shell = new WebSocket(`ws://${url.host}/shell/${id}`, token, { origin: url.origin });
  t.after(() => shell.terminate());
  assert.equal((await once(shell, "message"))[0].toString(), "ready");
  shell.send(sample);
  assert.deepEqual(await once(shell, "message"), [sample, true]);
  shell.close();
  await once(shell, "close");
  // Ctrl+] is ordinary input in the browser. Only an explicit request
  // from the page's Shut down button stops the VM.
  const typed = once(vm, "input");
  ws.send(Buffer.from([29]));
  assert.deepEqual(await typed, [Buffer.from([29])]);
  const stopped = once(vm, "shutdown");
  ws.send(JSON.stringify({ type: "shutdown" }));
  await stopped;
});

test("--app falls back to the console link when a configured browser is missing", async t => {
  const { openWindow } = await import("../lib/web/window.mjs");
  const original = process.env.TINYDOCK_BROWSER;
  t.after(() => {
    if (original === undefined) delete process.env.TINYDOCK_BROWSER;
    else process.env.TINYDOCK_BROWSER = original;
  });
  process.env.TINYDOCK_BROWSER = "tinydock-test-missing-browser";
  const warnings = [];
  await openWindow("http://127.0.0.1:12345/#private", message => warnings.push(message));
  assert.match(warnings.join(" "), /Open the console URL manually/);
});

test("dashboard image actions preserve tags, use the pull proxy and validate port mappings", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const id = "sha256:" + "1".repeat(64);
  const container = "2".repeat(64);
  const reference = "team/demo:stable";
  const calls = [];
  const engine = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body && JSON.parse(body)]);
    if (req.url === "/images/json") return res.end(JSON.stringify([
      { Id: id, RepoTags: [reference, "team/demo:latest"], Size: 512, Created: 123 },
      { Id: "sha256:" + "3".repeat(64), RepoTags: [], Size: 32, Created: 456 },
    ]));
    if (req.url.startsWith("/containers/create")) return res.end(JSON.stringify({ Id: container }));
    if (req.method === "DELETE") return res.writeHead(409).end(JSON.stringify({ message: "in use" }));
    res.writeHead(204).end();
  });
  const proxy = http.createServer((req, res) => {
    calls.push([req.method, req.url]);
    res.write('{"status":"downloading"}\n');
    if (req.url.includes("tag=stable")) res.end('{"errorDetail":{"message":"denied"}}\n');
    else res.end('{"status":"done"}\n');
  });
  for (const server of [engine, proxy]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
  }
  const web = await startWeb({ vm: new EventEmitter(), docker: true, mem: 512 });
  t.after(() => web.close());
  web.setDockerPort(engine.address().port, null, proxy);
  const url = new URL(web.url);
  const ws = new WebSocket(`ws://${url.host}/console`, url.hash.slice(1), { origin: url.origin });
  t.after(() => ws.terminate());
  await once(ws, "message");
  ws.send(JSON.stringify({ type: "status", list: true, images: true, protocol: 3 }));
  const state = JSON.parse((await once(ws, "message"))[0]);
  assert.deepEqual(state.images.map(i => i.tag), [reference, "team/demo:latest", null]);
  function action(action, options = {}) {
    return new Promise(resolve => {
      function receive(bytes) {
        const event = JSON.parse(bytes);
        if (!event.done) return;
        ws.off("message", receive);
        resolve(event);
      }
      ws.on("message", receive);
      ws.send(JSON.stringify({ type: "image", action, reference, id, ...options }));
    });
  }
  assert.equal((await action("run", { name: "site", ports: "8888:80, 5053:53/udp", command: "sleep 30" })).error, false);
  assert.deepEqual(calls.at(-2), ["POST", "/containers/create?name=site", {
    Image: reference, ExposedPorts: { "80/tcp": {}, "53/udp": {} },
    HostConfig: { PortBindings: { "80/tcp": [{ HostPort: "8888" }], "53/udp": [{ HostPort: "5053" }] } },
    Cmd: ["sleep", "30"],
  }]);
  assert.equal(calls.at(-1)[1], `/containers/${container}/start`);
  assert.equal((await action("run", { ports: "65536:80" })).error, true);
  assert.equal(calls.at(-1)[1], "/images/json");
  assert.equal((await action("remove", { id: "stale" })).error, true);
  assert.equal(calls.at(-1)[1], "/images/json");
  assert.equal((await action("remove")).text, "in use");
  assert.equal(calls.at(-1)[1], "/images/team%2Fdemo%3Astable?force=false&noprune=true");
  assert.equal((await action("pull")).text, "denied");
  assert.equal((await action("pull", { reference: "localhost:5000/team/demo" })).error, false);
  assert.deepEqual(calls.at(-1), ["POST", "/images/create?fromImage=localhost%3A5000%2Fteam%2Fdemo&tag=latest"]);
});

test("dashboard container actions stop, start and remove only listed containers", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const id = "4".repeat(64);
  let running = true;
  const calls = [];
  const engine = http.createServer((req, res) => {
    req.resume();
    calls.push([req.method, req.url]);
    if (req.url === `/containers/${id}/json`) return res.end(JSON.stringify({ Name: "/web", State: { Running: running } }));
    if (req.url.startsWith("/containers/" + "5".repeat(64))) return res.writeHead(404).end("{}");
    if (req.url === `/containers/${id}/stop?t=10`) {
      if (!running) return res.writeHead(304).end();
      running = false;
      return setTimeout(() => res.writeHead(204).end(), 50);
    }
    if (req.url === `/containers/${id}/start`) { running = true; return res.writeHead(204).end(); }
    if (req.method === "DELETE") return res.writeHead(204).end();
    res.writeHead(500).end("{}");
  });
  engine.listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => engine.close());
  const web = await startWeb({ vm: new EventEmitter(), docker: true, mem: 512 });
  t.after(() => web.close());
  web.setDockerPort(engine.address().port, null, null);
  const url = new URL(web.url);
  const ws = new WebSocket(`ws://${url.host}/console`, url.hash.slice(1), { origin: url.origin });
  t.after(() => ws.terminate());
  await once(ws, "message");
  const replies = [];
  ws.on("message", bytes => { const m = JSON.parse(bytes); if (m.type === "container") replies.push(m); });
  async function action(action, target = id) {
    const n = replies.length;
    ws.send(JSON.stringify({ type: "container", action, id: target }));
    while (replies.length === n) await new Promise(r => setTimeout(r, 5));
    return replies.at(-1);
  }
  assert.deepEqual(await action("stop"), { type: "container", id, action: "stop", text: "Stopped web.", done: true, error: false });
  assert.equal((await action("stop")).text, "web was already stopped.");
  assert.equal((await action("remove")).text, "Removed web.");
  assert.deepEqual(calls.at(-1), ["DELETE", `/containers/${id}?v=false`]);
  assert.equal((await action("start")).text, "Started web.");
  const refused = await action("remove");
  assert.deepEqual([refused.error, refused.text], [true, "Stop web before removing it."]);
  assert.notEqual(calls.at(-1)[0], "DELETE");
  assert.match((await action("stop", "5".repeat(64))).text, /no longer exists/);
  assert.match((await action("kill")).text, /Unknown container action/);
  assert.match((await action("stop", "../images")).text, /Invalid container ID/);
  // A second container action while one runs is refused, not queued.
  ws.send(JSON.stringify({ type: "container", action: "stop", id }));
  const busy = await action("start");
  assert.deepEqual([busy.error, busy.text], [true, "Another container action is already running."]);
});

test("duplicating starts a new container and cleans up after a failed start", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const id = "6".repeat(64), created = "7".repeat(64), calls = [];
  let conflict = true;
  const engine = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body && JSON.parse(body)]);
    if (req.url === `/containers/${id}/json`) return res.end(JSON.stringify({ Id: id, Name: "/web", Image: "sha256:1", State: { Running: true },
      Config: { Image: "nginx", Env: ["A=1"], Cmd: null }, HostConfig: { PortBindings: { "80/tcp": [{ HostPort: "8080" }] } } }));
    if (req.url === "/containers/json") return res.end(JSON.stringify([{ Id: id, Ports: [{ PublicPort: 8080, Type: "tcp" }] }]));
    if (req.url === "/images/sha256%3A1/json") return res.end(JSON.stringify({ Config: {} }));
    if (req.url.startsWith("/containers/create")) return res.writeHead(201).end(JSON.stringify({ Id: created }));
    if (req.url === `/containers/${created}/start` && conflict) return res.writeHead(500).end(JSON.stringify({ message: "driver failed (abc): Bind for 0.0.0.0:8080 failed: port is already allocated" }));
    res.writeHead(204).end();
  });
  engine.listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => engine.close());
  const web = await startWeb({ vm: new EventEmitter(), docker: true, mem: 512 });
  t.after(() => web.close());
  web.setDockerPort(engine.address().port, null, null);
  const url = new URL(web.url);
  const ws = new WebSocket(`ws://${url.host}/console`, url.hash.slice(1), { origin: url.origin });
  t.after(() => ws.terminate());
  await once(ws, "message");
  async function ask(message) {
    ws.send(JSON.stringify(message));
    return JSON.parse((await once(ws, "message"))[0]);
  }
  const { settings } = await ask({ type: "settings", id });
  assert.deepEqual([settings.name, settings.ports, settings.env], ["web", "8081:80", "A=1"], "the running original keeps 8080");
  assert.deepEqual(settings.moved, [{ from: 8080, to: 8081 }]);
  const form = { type: "container", action: "duplicate", id, ...settings, name: "web-2", privileged: true };
  const failed = await ask(form);
  assert.deepEqual([failed.error, failed.text], [true, "Host port 8080 is already in use. Choose another host port."]);
  assert.deepEqual(calls.at(-1).slice(0, 2), ["DELETE", `/containers/${created}?v=true&force=true`]);
  conflict = false;
  const ok = await ask(form);
  assert.deepEqual([ok.error, ok.container, ok.text], [false, created, "Started web-2 with the settings of web"]);
  const create = calls.findLast(c => c[1].startsWith("/containers/create"));
  assert.equal(create[1], "/containers/create?name=web-2");
  assert.equal(create[2].HostConfig.Privileged, true);
  assert.ok(!calls.some(c => c[0] !== "GET" && c[1].includes(id)), "the original is never changed");
  assert.match((await ask({ type: "settings", id: "../x" })).error, /Invalid container ID/);
});

test("a cluster has one dashboard with each VM's console and load", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const vms = [1, 2].map(n => Object.assign(new EventEmitter(), {
    info: { docker: "29", ip: `10.0.2.${14 + n}`, data: "tmpfs" }, input: [], sizes: [],
    write(data) { this.input.push(String(data)); },
    resize(...size) { this.sizes.push(size); },
    // CPU ticks, RAM in KiB, bytes received and sent, then two file systems.
    run: async () => ({ rc: 0, output: `${50 * n} 0 0 ${100 - 50 * n} 0 0 0 0\n1000 600\n${n} 10\n5000 100\n5000 20` }),
  }));
  const id = "a".repeat(64);
  const engine = http.createServer((req, res) => res.end(JSON.stringify([
    { Id: id, Names: ["/db"], State: "running", Image: "postgres", Status: "Up", VM: 2 }])));
  engine.listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => engine.close());
  const web = await startWeb({ vms, docker: true, mem: 1536 });
  t.after(() => web.close());
  web.setDockerPort(engine.address().port, null, null);
  vms[0].emit("console", Buffer.from("first"));
  vms[1].emit("console", Buffer.from("second"));

  const url = new URL(web.url);
  const ws = new WebSocket(`ws://${url.host}/console`, url.hash.slice(1), { origin: url.origin });
  t.after(() => ws.terminate());
  const received = [];
  ws.on("message", data => { received.push(String(data)); });
  const next = async () => {
    while (!received.length) await once(ws, "message");
    return received.shift();
  };
  assert.equal(await next(), "first");
  ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 30 }));
  ws.send(JSON.stringify({ type: "console", vm: 1 }));
  assert.deepEqual(JSON.parse(await next()), { type: "console", vm: 1 });
  assert.equal(await next(), "second");
  vms[0].emit("console", Buffer.from("hidden"));
  vms[1].emit("console", Buffer.from("shown"));
  assert.equal(await next(), "shown");
  ws.send(Buffer.from("ls"));
  ws.send(JSON.stringify({ type: "console", vm: 7 }));

  ws.send(JSON.stringify({ type: "status", list: true, protocol: 7 }));
  const state = JSON.parse(await next());
  assert.deepEqual([vms[0].input, vms[1].input], [[], ["ls"]]);
  assert.deepEqual([vms[0].sizes, vms[1].sizes], [[[90, 30]], [[90, 30]]]);
  assert.equal(state.nodes, 2);
  assert.equal(state.containers[0].vm, 2);
  assert.deepEqual(state.vms.map(({ cpu }) => cpu), [50, 100]);
  assert.deepEqual([state.usage.cpu, state.usage.memory, state.usage.storage], [75, 800 * 1024, 240 * 1024]);

  // The page can shut down and add VMs, and sees the ones that are off.
  const slots = [{ vm: 1, state: "running" }, { vm: 2, state: "running" }], asked = [];
  web.setCluster({ list: () => slots,
    stop: async number => { asked.push(number); slots[1].state = "off"; web.setVM(1, undefined); return "VM 2 is shut down"; },
    add: async () => { throw new Error("Not enough free memory"); } });
  ws.send(JSON.stringify({ type: "vm", action: "stop", id: 2 }));
  // The terminal showed VM 2, so it goes back to the first.
  assert.deepEqual(JSON.parse(await next()), { type: "console", vm: 0 });
  assert.equal(await next(), "firsthidden");
  assert.deepEqual(JSON.parse(await next()), { type: "vm", id: 2, action: "stop", text: "VM 2 is shut down", done: true, error: false });
  ws.send(JSON.stringify({ type: "vm", action: "close", id: 1 }));
  assert.equal(JSON.parse(await next()).error, true);
  ws.send(JSON.stringify({ type: "vm", action: "add" }));
  assert.equal(JSON.parse(await next()).text, "Not enough free memory");
  assert.deepEqual(asked, [2]);
  ws.send(JSON.stringify({ type: "status", list: true, protocol: 9 }));
  const later = JSON.parse(await next());
  assert.deepEqual(later.slots, slots);
  assert.equal(later.vms[1], null);
  assert.equal(later.usage.memory, 400 * 1024);
});

test("the page lists the snapshots, also without Docker, and says when it cannot", {
  skip: !startWeb && "web dependencies omitted", timeout: 10000,
}, async t => {
  const vm = Object.assign(new EventEmitter(), { write() {}, resize() {} });
  let snapshots = () => [{ dir: "/s", bytes: 1 }];
  const copies = Object.assign(new EventEmitter(), { list: () => [], close() {} });
  const web = await startWeb({ vm, mem: 256, docker: false, snapshots: async () => snapshots(), copies });
  t.after(() => web.close());
  const url = new URL(web.url), ws = new WebSocket(`ws://${url.host}/console`, url.hash.slice(1), { origin: url.origin });
  t.after(() => ws.terminate());
  await once(ws, "message");
  const ask = () => new Promise(resolve => {
    ws.on("message", function answer(data) {
      const message = JSON.parse(data);
      if (message.type === "snapshots") { ws.off("message", answer); resolve(message); }
    });
    ws.send('{"type":"snapshots"}');
  });
  assert.deepEqual(await ask(), { type: "snapshots", snapshots: [{ dir: "/s", bytes: 1 }] });
  snapshots = () => { throw new Error("no access"); };
  assert.deepEqual(await ask(), { type: "snapshots", error: "no access" });
});
