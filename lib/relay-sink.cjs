// Preloaded into the rootlessRelay child for --network sink. No connection of a VM
// leaves this computer. Each one ends here, gets a plausible answer, and is told to
// tinydock (process.send). The relay itself is unmodified: this replaces the only
// ways out of the process, connect() of TCP and send() of UDP. With TINYDOCK_SINK=some,
// that is only for hosts that have an answer of the user, and the others are reached as usual.
"use strict";
const dgram = require("node:dgram");
const http = require("node:http");
const net = require("node:net");
const tls = require("node:tls");
const { Certificates } = require("./sink-certificates.cjs");

const MAX_DATA = 1024 * 1024; // kept of each connection
const certificates = new Certificates();
const names = new Map(), addresses = new Map(); // of the names that a VM looked up
let lastId = 0;
const some = process.env.TINYDOCK_SINK === "some";
let rules = []; // see setRules

const tell = message => { if (process.connected) process.send(message, () => {}); };
function entry(values) {
  const one = { id: ++lastId, time: Date.now(), ...values, host: names.get(values.address) ?? values.address, bytes: 0 };
  const parts = [];
  let kept = 0, timer;
  const send = () => { clearTimeout(timer); timer = undefined; tell({ type: "sink", entry: { ...one, data: Buffer.concat(parts).toString("base64") } }); };
  return {
    one,
    add(data) {
      one.bytes += data.length;
      if (kept < MAX_DATA) { parts.push(Buffer.from(data.subarray(0, MAX_DATA - kept))); kept += Math.min(data.length, MAX_DATA - kept); }
      timer ??= setTimeout(send, 100);
    },
    send,
  };
}

// Every name exists. Each has an address of its own, so that a later connection
// to it still has the name. The range is reserved for tests (RFC 2544).
function addressOf(name) {
  let address = addresses.get(name);
  if (!address) {
    const n = addresses.size % 131000 + 1;
    address = `198.${18 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`;
    addresses.set(name, address);
    names.set(address, name);
  }
  return address;
}

const FAKE = /^198\.1[89]\./;
// Whether this name or address ends here. One that had an answer once has its address from here.
const ours = host => !some || FAKE.test(host) || rules.some(rule => rule.name.test(host));
if (some) {
  // The rules of --network are for the real hosts.
  const { Egress, parseDNS } = require("rootlessrelay/egress.js"), { allows, query } = Egress.prototype;
  Egress.prototype.allows = function (address, port) { return ours(address) || allows.call(this, address, port); };
  Egress.prototype.query = function (packet, server) {
    const name = parseDNS(packet)?.name;
    return name !== undefined && ours(name) ? true : query.call(this, packet, server);
  };
}

function answerDNS(query) {
  if (query.length < 17 || query.readUInt16BE(4) !== 1 || query[2] & 0x80) return;
  const labels = [];
  let at = 12;
  while (query[at]) {
    if (query[at] > 63 || at + 1 + query[at] >= query.length) return;
    labels.push(query.toString("latin1", at + 1, at + 1 + query[at]));
    at += 1 + query[at];
  }
  const end = at + 5;
  if (end > query.length) return;
  const name = labels.join(".").toLowerCase();
  if (!ours(name)) return;
  const type = query.readUInt16BE(at + 1);
  const head = Buffer.from(query.subarray(0, end));
  head.writeUInt16BE((query.readUInt16BE(2) & 0x7900) | 0x8080, 2);
  head.fill(0, 6, 12);
  let record = Buffer.alloc(0);
  if (type === 1) {
    head.writeUInt16BE(1, 6);
    record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...addressOf(name).split(".").map(Number)]);
  }
  return { name, type, answer: Buffer.concat([head, record]) };
}

// UDP. The relay makes a socket for each flow. Those for published ports are bound first.
const bound = new WeakSet(), flows = new WeakMap(), { bind, send: _send } = dgram.Socket.prototype;
dgram.Socket.prototype.bind = function (...args) { bound.add(this); return bind.apply(this, args); };
dgram.Socket.prototype.send = function (data, ...args) {
  if (bound.has(this)) return _send.call(this, data, ...args);
  const [port, address] = args, payload = Buffer.from(data);
  if (some && !(port === 53 && answerDNS(payload)) && !ours(address)) return _send.call(this, data, ...args);
  if (typeof port !== "number" || !net.isIPv4(address)) throw new Error("tinydock sink: unexpected use of UDP");
  const dns = port === 53 ? answerDNS(payload) : undefined;
  if (dns) {
    const types = { 1: "A", 5: "CNAME", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 65: "HTTPS" };
    tell({ type: "sink", entry: { id: ++lastId, time: Date.now(), protocol: "dns", host: dns.name, address, port, query: types[dns.type] ?? String(dns.type), bytes: payload.length, data: "" } });
    setImmediate(() => this.emit("message", dns.answer, { address, port, family: "IPv4", size: dns.answer.length }));
    return;
  }
  let flow = flows.get(this);
  if (!flow) flows.set(this, flow = entry({ protocol: "udp", address, port }));
  flow.add(payload);
};

// TCP. The connection goes to a server in this process, which knows it by its port.
const connect = net.Socket.prototype.connect, waiting = new Map(), arrived = new Map();
const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
  socket.on("error", () => {});
  const place = waiting.get(socket.remotePort);
  waiting.delete(socket.remotePort);
  if (place) return serve(socket, place);
  arrived.set(socket.remotePort, socket);
  setTimeout(() => { if (arrived.get(socket.remotePort) === socket) { arrived.delete(socket.remotePort); socket.destroy(); } }, 1000).unref(); // not from the relay
});
server.on("error", error => { console.error(`tinydock sink: ${error.message}`); process.exit(1); });
server.listen(0, "127.0.0.1");
server.unref();
net.Socket.prototype.connect = function (...args) {
  const [options, done] = Array.isArray(args[0]) ? args[0] : args, { host, port } = options ?? {};
  if (some && !(net.isIPv4(host) && ours(host))) return connect.apply(this, args);
  if (!net.isIPv4(host) || !Number.isInteger(port)) {
    process.nextTick(() => this.destroy(new Error("tinydock sink: no such address")));
    return this;
  }
  const go = () => {
    if (this.destroyed) return;
    // Before the relay's own listener, so that the place is known first.
    this.once("connect", () => {
      const local = this.localPort, early = arrived.get(local), place = { address: host, port };
      if (early) { arrived.delete(local); serve(early, place); } else waiting.set(local, place);
      this.once("close", () => waiting.delete(local));
    });
    if (typeof done === "function") this.once("connect", done);
    connect.call(this, { port: server.address().port, host: "127.0.0.1" });
  };
  if (server.listening) go(); else server.once("listening", go);
  return this;
};

const HTTP = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|[A-Z]{3,12}) \S+ HTTP\/1\.[01]\r?\n/;
const MAYBE_HTTP = /^[A-Z]{1,12}( \S*( (H(T(T(P(\/[\d.]*)?)?)?)?)?)?)?$/;
const places = new WeakMap(), UNTRUSTED = "hangs up, perhaps because it does not trust the certificate of the sink";

function serve(socket, place, secure) {
  const protocol = secure ? "tls" : "tcp";
  // A mail server speaks first.
  if ([25, 465, 587, 2525].includes(place.port) && (secure || place.port !== 465)) return mail(socket, place);
  let first = Buffer.alloc(0), record;
  const quiet = note => { record = entry({ protocol, ...place }); if (first.length) record.add(first); else record.one.note = note; record.send(); };
  const silent = setTimeout(quiet, 1000, "sends nothing");
  const start = data => {
    first = Buffer.concat([first, data]);
    const text = first.toString("latin1", 0, 8192), line = text.split("\n")[0];
    // A request can come in pieces.
    if (first.length < 8192 && !text.includes("\n") && MAYBE_HTTP.test(line) && !HTTP.test(text)) return;
    socket.off("data", start);
    clearTimeout(silent);
    socket.pause();
    // It was only slow. What follows has an entry of its own.
    const forget = () => { if (record) tell({ type: "sink", entry: { id: record.one.id, gone: true, data: "" } }); };
    if (!secure && first[0] === 22 && first[1] === 3) { forget(); socket.unshift(first); return encrypted(socket, place); }
    if (HTTP.test(text)) {
      forget();
      socket.unshift(first);
      places.set(socket, { ...place, secure });
      web.emit("connection", socket);
      socket.resume();
      return;
    }
    record ??= entry({ protocol, ...place });
    delete record.one.note;
    record.add(first);
    socket.on("data", more => record.add(more));
    socket.resume();
  };
  socket.on("data", start);
  let done = false;
  const end = note => {
    clearTimeout(silent);
    if (done) return;
    done = true;
    if (!record && socket.listeners("data").includes(start)) quiet(note);
  };
  socket.on("end", () => { end(secure ? UNTRUSTED : "sends nothing"); socket.end(); });
  socket.on("close", () => end(secure ? UNTRUSTED : "hangs up"));
  socket.resume();
}

function encrypted(socket, place) {
  const host = names.get(place.address) ?? place.address;
  let asked = host;
  const context = name => tls.createSecureContext(certificates.for(name));
  const inside = new tls.TLSSocket(socket, { isServer: true, secureContext: context(host), ALPNProtocols: ["http/1.1"], SNICallback: (name, done) => {
    asked = /^[\w.-]{1,253}$/.test(name) ? name.toLowerCase() : host;
    try { done(null, context(asked)); } catch (error) { done(error); }
  } });
  let ready = false;
  inside.once("secure", () => { ready = true; serve(inside, place, true); });
  const failed = note => {
    if (ready) return;
    ready = true;
    const record = entry({ protocol: "tls", ...place });
    Object.assign(record.one, { host: asked, note });
    record.send();
  };
  inside.on("error", ({ message }) => failed(/alert|certificate/i.test(message) ? "does not trust the certificate of the sink" : `TLS failed: ${message.split("\n")[0].slice(0, 200)}`));
  for (const event of ["end", "close"]) for (const one of [inside, socket]) one.on(event, () => failed(UNTRUSTED));
}

// Answers of the user, see mock.mjs. The first rule that fits is used. One with several
// answers gives them in turn, and then the last one again and again.
function setRules(all) {
  rules = all.map(rule => ({ ...rule, name: new RegExp(rule.name), host: new RegExp(rule.host), path: new RegExp(rule.path, "s"), query: rule.query === undefined ? undefined : new RegExp(rule.query, "s"), used: 0,
    answers: rule.answers.map(one => ({ ...one, body: Buffer.from(one.body, "base64") })) }));
}
function answerOf(secure, method, { host, port }, url) {
  const at = url.indexOf("?"), where = at < 0 ? url : url.slice(0, at), query = at < 0 ? "" : url.slice(at + 1);
  const rule = rules.find(rule => (!rule.method || rule.method === method) && (!rule.scheme || rule.scheme === (secure ? "https" : "http")) &&
    (rule.host.test(`${host}:${port}`) || (port === (secure ? 443 : 80) && rule.host.test(host))) && rule.path.test(where) && (!rule.query || rule.query.test(query)));
  return rule && { key: rule.key, answer: rule.answers[Math.min(rule.used++, rule.answers.length - 1)] };
}
process.on("message", message => {
  if (message?.type !== "sink-rules") return;
  setRules(message.rules);
  tell({ type: "sink-rules-set", id: message.id });
});

const web = http.createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => {
  const { secure, ...place } = places.get(req.socket) ?? {};
  const record = entry({ protocol: secure ? "https" : "http", ...place });
  Object.assign(record.one, { method: req.method, path: req.url, headers: req.rawHeaders });
  const site = /^([\w.-]+)(:\d+)?$/.exec(req.headers.host ?? "")?.[1];
  if (site) record.one.host = site.toLowerCase();
  const mock = answerOf(secure, req.method, record.one, req.url);
  if (mock) Object.assign(record.one, { mock: mock.key, status: mock.answer.status, ...(mock.answer.fail && { status: undefined, note: mock.answer.fail === "hang" ? "gets no answer" : "is broken off" }) });
  else if (some) Object.assign(record.one, { status: 404, note: "has no answer in the file" });
  req.on("data", data => record.add(data));
  req.on("error", () => record.send());
  req.on("end", () => {
    record.send();
    if (!mock && some) return res.writeHead(404, { "Content-Type": "text/plain" }).end("tinydock: the --mock file has no answer for this\n");
    if (!mock) return res.writeHead(200, { "Content-Type": "text/plain" }).end("ok\n");
    const { status, headers, body, delay, fail } = mock.answer;
    if (fail === "hang") return;
    const timer = setTimeout(() => {
      if (fail === "reset") return req.socket.destroy();
      const empty = status === 204 || status === 304;
      res.writeHead(status, { ...headers, ...(!empty && { "Content-Length": body.length }) }).end(empty ? undefined : body);
    }, delay);
    res.on("close", () => clearTimeout(timer));
  });
});
web.on("clientError", (_, socket) => socket.destroy());

function mail(socket, place) {
  const record = entry({ protocol: "smtp", ...place });
  let rest = "", content = false;
  socket.on("data", data => {
    record.add(data);
    rest += data.toString("latin1");
    for (let end; (end = rest.indexOf("\n")) >= 0;) {
      const line = rest.slice(0, end).trimEnd();
      rest = rest.slice(end + 1);
      if (content) { if (line === ".") { content = false; socket.write("250 ok\r\n"); } continue; }
      const word = line.slice(0, 4).toUpperCase();
      if (word === "DATA") { content = true; socket.write("354 go on\r\n"); }
      else if (word === "QUIT") socket.end("221 bye\r\n");
      else if (word === "AUTH") socket.write("235 ok\r\n");
      else if (word === "STAR") socket.write("502 no\r\n");
      else socket.write(word === "EHLO" ? "250-sink\r\n250 AUTH PLAIN\r\n" : "250 ok\r\n");
    }
    if (rest.length > 65536) rest = "";
  });
  socket.on("end", () => { record.send(); socket.end(); });
  socket.write("220 sink ESMTP\r\n");
  socket.resume();
}

tell({ type: "sink-ready", ca: certificates.ca });
