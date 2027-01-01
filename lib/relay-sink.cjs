// Preloaded into the rootlessRelay child, for --network. It decides which connections of a
// VM leave this computer, and can change that while the VM runs (see "network" below):
//   off   as the relay's own rules say (EGRESS), or all
//   all   none leaves. Each ends here, gets a plausible answer, and is told to tinydock
//   some  the same for hosts that have an answer of the user. Others are as in "off"
// With "silent", what the rules do not allow gets no answer at all, as behind many routers.
// The relay itself is unmodified: this replaces the only ways out of the process,
// connect() of TCP and send() of UDP, and the object that has its rules. For silence, it also
// takes packets away before the relay sees them.
"use strict";
const dgram = require("node:dgram");
const http = require("node:http");
const net = require("node:net");
const tls = require("node:tls");
const { Certificates } = require("./sink-certificates.cjs");

const MAX_DATA = 1024 * 1024; // kept of each connection
let certificates; // made when they are first needed
const names = new Map(), addresses = new Map(); // of the names that a VM looked up
let lastId = 0;
let mode = { 1: "all", some: "some" }[process.env.TINYDOCK_SINK] ?? "off";
let rules = []; // see setRules
let silent = process.env.TINYDOCK_SILENT === "1";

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
const dead = new Set(); // those of names that only exist for silence
function addressOf(name, never = false) {
  let address = addresses.get(name);
  if (!address) {
    const n = addresses.size % 131000 + 1;
    address = `198.${18 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`;
    addresses.set(name, address);
    names.set(address, name);
  }
  if (never) dead.add(address); else dead.delete(address);
  return address;
}

const FAKE = /^198\.1[89]\./;
// Whether this name or address ends here. One that had an answer once has its address from here.
const ours = host => mode === "all" || (certificates && FAKE.test(host)) || (mode === "some" && rules.some(rule => rule.name.test(host)));

// The relay asks one object of the class Egress for the whole time. This one passes the
// questions on to the rules that hold now. Without rules, all is allowed except for servers
// that are only for programs on this computer.
const HERE = /^(127|0)\./;
const egress = require("rootlessrelay/egress.js"), { Egress, parseDNS } = egress;
const dnsServer = process.env.DNS_SERVER_IP || "8.8.8.8", answers = new Map(); // of DNS, by name
const limits = text => text === undefined ? undefined : new Egress(text, { dnsServer });
let current = limits(process.env.EGRESS);
process.env.EGRESS ??= ""; // so that the relay asks
egress.Egress = class {
  allows(address, port) {
    if (dead.has(address)) return false;
    if (ours(address)) return true;
    return current ? current.allows(address, port) : !HERE.test(address) || (address === dnsServer && port === 53);
  }
  query(packet, server) {
    const name = parseDNS(packet)?.name;
    if (name !== undefined && ours(name)) return true;
    if (!current) return !HERE.test(server) || server === dnsServer ? true : undefined;
    const answer = current.query(packet, server);
    // A name that is not allowed exists, but nothing answers at its address.
    return silent && answer !== true && answer !== undefined ? answerDNS(packet, true)?.answer : answer;
  }
  learn(packet) {
    const name = parseDNS(packet)?.name;
    if (name !== undefined) {
      // For rules that come later: a program does not ask again for an address that it has.
      answers.delete(name);
      answers.set(name, Buffer.from(packet));
      if (answers.size > 5000) answers.delete(answers.keys().next().value);
    }
    current?.learn(packet);
  }
};

// Whether the relay does not hear of this frame: the first packet of a connection that is not
// allowed. The relay would refuse it. Others in the network of the VMs are not its business.
function unheard(frame) {
  if (frame.length < 54 || frame.readUInt16BE(12) !== 0x0800 || frame[23] !== 6 || frame.readUInt16BE(20) & 0x1fff) return false;
  const tcp = 14 + (frame[14] & 15) * 4, address = frame.subarray(30, 34).join(".");
  if (frame.length < tcp + 14 || (frame[tcp + 13] & 0x12) !== 2 || address.startsWith("10.0.2.")) return false;
  return !egress.Egress.prototype.allows(address, frame.readUInt16BE(tcp + 2));
}
const WebSocket = require(require.resolve("ws", { paths: [require.resolve("rootlessrelay")] })), { emit } = WebSocket.prototype;
WebSocket.prototype.emit = function (event, data, ...more) {
  if (silent && event === "message" && more[0] === true && unheard(data)) return true;
  return emit.call(this, event, data, ...more);
};

function answerDNS(query, never = false) {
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
  if (!never && !ours(name)) return;
  const type = query.readUInt16BE(at + 1);
  const head = Buffer.from(query.subarray(0, end));
  head.writeUInt16BE((query.readUInt16BE(2) & 0x7900) | 0x8080, 2);
  head.fill(0, 6, 12);
  let record = Buffer.alloc(0);
  if (type === 1) {
    head.writeUInt16BE(1, 6);
    record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...addressOf(name, never).split(".").map(Number)]);
  }
  return { name, type, answer: Buffer.concat([head, record]) };
}

// UDP. The relay makes a socket for each flow. Those for published ports are bound first.
const bound = new WeakSet(), flows = new WeakMap(), { bind, send: _send } = dgram.Socket.prototype;
dgram.Socket.prototype.bind = function (...args) { bound.add(this); return bind.apply(this, args); };
dgram.Socket.prototype.send = function (data, ...args) {
  if (bound.has(this)) return _send.call(this, data, ...args);
  // Node asks again, with a list, once the socket of the first packet is ready.
  const [port, address] = args, payload = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  if (mode !== "all" && !(port === 53 && answerDNS(payload)) && !ours(address)) {
    // This binds the socket too, but not for a published port.
    try { return _send.call(this, data, ...args); } finally { bound.delete(this); }
  }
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
const connect = net.Socket.prototype.connect, waiting = new Map(), arrived = new Map(), outside = new Map();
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
// Servers of tinydock itself, which the VMs of a cluster reach at the gateway's address
const own = new Set((process.env.HOST_PORTS ?? "").split(",").filter(Boolean).map(pair => Number(pair.split(":").at(-1))));
net.Socket.prototype.connect = function (...args) {
  const [options, done] = Array.isArray(args[0]) ? args[0] : args, { host, port } = options ?? {};
  if (host === "127.0.0.1" && own.has(port)) return connect.apply(this, args);
  const recorded = recording?.ports.has(port) && net.isIPv4(host) && !host.startsWith("127.") && !ours(host);
  if (mode !== "all" && !recorded && !(net.isIPv4(host) && ours(host))) {
    // Not those to this computer, which are ports that tinydock itself has opened.
    if (net.isIPv4(host) && !host.startsWith("127.")) { outside.set(this, { host, port }); this.once("close", () => outside.delete(this)); }
    return connect.apply(this, args);
  }
  if (!net.isIPv4(host) || !Number.isInteger(port)) {
    process.nextTick(() => this.destroy(new Error("tinydock sink: no such address")));
    return this;
  }
  const go = () => {
    if (this.destroyed) return;
    // Before the relay's own listener, so that the place is known first.
    this.once("connect", () => {
      const local = this.localPort, early = arrived.get(local), place = { address: host, port, real: recorded };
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
const places = new WeakMap(), UNTRUSTED = "hangs up before it is encrypted: it does not trust the certificate of the sink, or ran out of time";

function serve(socket, place, secure) {
  if (place.real) return secure ? answerFrom(socket, { ...place, secure }) : look(socket, place);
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
  rules = all.map(rule => ({ ...rule, name: new RegExp(rule.name), host: new RegExp(rule.host), path: new RegExp(rule.path, "s"), query: rule.query === undefined ? undefined : new RegExp(rule.query, "s"), used: new Map(), given: new Map(),
    answers: rule.answers.map(one => ({ ...one, body: Buffer.from(one.body, "base64") })) }));
}
// text: all that was sent, for answers that are only for some requests
function answerOf(secure, method, { host, port }, url, headers, text) {
  const at = url.indexOf("?"), where = at < 0 ? url : url.slice(0, at), query = at < 0 ? "" : url.slice(at + 1);
  for (const rule of rules) {
    if ((rule.method && rule.method !== method) || (rule.scheme && rule.scheme !== (secure ? "https" : "http")) ||
      !(rule.host.test(`${host}:${port}`) || (port === (secure ? 443 : 80) && rule.host.test(host))) || !rule.path.test(where) || (rule.query && !rule.query.test(query))) continue;
    // Those for this request come before those for all. Each of the two is a list of its own.
    const special = rule.answers.filter(one => one.match !== undefined && text.includes(one.match)), list = special.length ? special : rule.answers.filter(one => one.match === undefined);
    if (!list.length) continue;
    const name = JSON.stringify(special.map(one => one.match)), by = list.find(one => one.same)?.same, value = by && headers[by];
    const known = value === undefined ? undefined : rule.given.get(value);
    if (known) return { key: rule.key, again: true, answer: { ...known, delay: 0 } };
    const used = rule.used.get(name) ?? 0, answer = list[Math.min(used, list.length - 1)];
    rule.used.set(name, used + 1);
    // What had no success can be tried again.
    if (value !== undefined && !answer.fail && answer.status < 300) rule.given.set(value, answer);
    return { key: rule.key, answer };
  }
}
function begin() {
  if (certificates) return;
  certificates = new Certificates();
  tell({ type: "sink-ready", ca: certificates.ca });
}
process.on("message", message => {
  if (message?.type === "sink-rules") {
    setRules(message.rules);
    tell({ type: "sink-rules-set", id: message.id });
  }
  if (message?.type === "record") {
    recording = message.on ? { ports: new Set([80, 443, ...message.ports]), hosts: message.hosts.map(host => new RegExp(host)) } : undefined;
    if (recording) begin();
    // A program that keeps its connection would not be seen. It connects again.
    for (const [socket, { port }] of outside) if (recording?.ports.has(port)) socket.destroy();
    tell({ type: "record-set", id: message.id });
  }
  if (message?.type === "network") {
    current = limits(message.egress);
    silent = message.silent === true;
    for (const packet of answers.values()) current?.learn(packet);
    mode = message.mode;
    if (mode !== "off") begin();
    // What is no longer allowed, or would now end here, does not go on either.
    let closed = 0;
    for (const [socket, { host, port }] of outside) {
      if (mode === "all" || ours(host) || (current && !current.allows(host, port))) { socket.destroy(); closed++; }
    }
    tell({ type: "network-set", id: message.id, closed });
  }
});

// While tinydock record runs: requests go on to the real host, and its answers are told.
// Whatever is no HTTP, or for a host that is not wanted, is passed on unread.
let recording; // { ports, hosts }
const wanted = name => !recording?.hosts.length || recording.hosts.some(host => host.test(name));
const HOP = /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade)$/i, MAX_ANSWER = 10 * 1024 * 1024;

function look(socket, place) {
  let first = Buffer.alloc(0);
  const pass = () => {
    clearTimeout(silent);
    socket.off("data", more).pause();
    if (first.length) socket.unshift(first);
    const real = reach(place);
    for (const [from, to] of [[socket, real], [real, socket]]) from.on("error", () => to.destroy()).on("close", () => { if (from.destroyed && !from.readableEnded) to.destroy(); }).pipe(to);
  };
  const more = data => {
    first = Buffer.concat([first, data]);
    const text = first.toString("latin1");
    if (first[0] === 22 && first.length > 5 && first.length < 5 + first.readUInt16BE(3)) return;
    if (first[0] !== 22 && first.length < 65536 && (MAYBE_HTTP.test(text) || (HTTP.test(text) && !text.includes("\r\n\r\n")))) return;
    const secure = first[0] === 22 && first.length > 5, name = secure ? helloName(first) : HTTP.test(text) ? /\r\nhost:[ \t]*([^\s:]+)/i.exec(text)?.[1] ?? place.address : undefined;
    if ((!secure && name === undefined) || !wanted((name ?? place.address).toLowerCase())) return pass();
    clearTimeout(silent);
    socket.off("data", more).pause();
    socket.unshift(first);
    if (secure) { if (name) names.set(place.address, name.toLowerCase()); encrypted(socket, { ...place, name }); } else answerFrom(socket, place);
  };
  const silent = setTimeout(pass, 500); // perhaps the server speaks first
  socket.on("data", more).resume();
}

// The host name in the first message of TLS
function helloName(hello) {
  try {
    let at = 5 + 4 + 2 + 32;
    at += 1 + hello[at];
    at += 2 + hello.readUInt16BE(at);
    at += 1 + hello[at];
    const end = at + 2 + hello.readUInt16BE(at);
    for (at += 2; at + 4 <= end; at += 4 + hello.readUInt16BE(at + 2)) {
      if (hello.readUInt16BE(at) === 0) return hello.toString("latin1", at + 9, at + 9 + hello.readUInt16BE(at + 7));
    }
  } catch {}
}

function reach({ address, port }) {
  const real = new net.Socket({ allowHalfOpen: true });
  outside.set(real, { host: address, port });
  real.once("close", () => outside.delete(real));
  connect.call(real, { host: address, port });
  return real;
}
function answerFrom(socket, place) {
  places.set(socket, place);
  through.emit("connection", socket);
  socket.resume();
}
function ask(req, headers) {
  const place = places.get(req.socket), raw = reach(place);
  const createConnection = () => place.secure ? tls.connect({ socket: raw, servername: place.name, host: place.name ?? place.address, ALPNProtocols: ["http/1.1"] }) : raw;
  return { place, asked: http.request({ method: req.method, path: req.url, headers, setHost: false, createConnection }) };
}
const pairs = (raw, keep) => { const list = []; for (let i = 0; i < raw.length; i += 2) if (keep(raw[i])) list.push(raw[i], raw[i + 1]); return list; };

const through = http.createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => {
  // Whole and readable, not packed or "not modified".
  const headers = pairs(req.rawHeaders, name => !HOP.test(name) && !/^(accept-encoding|if-none-match|if-modified-since)$/i.test(name));
  // Node does not do this by itself for a method that seldom has a body, such as DELETE.
  if (req.headers["transfer-encoding"]) headers.push("Transfer-Encoding", "chunked");
  const { place, asked } = ask(req, headers);
  const about = { time: Date.now(), method: req.method, secure: Boolean(place.secure), host: req.headers.host ?? place.address, path: req.url, sent: req.rawHeaders };
  asked.on("response", answer => {
    const parts = [];
    let size = 0;
    // Node reads status lines that it refuses to write.
    res.writeHead(answer.statusCode < 200 ? 502 : answer.statusCode, answer.statusMessage.replace(/[^\x20-\x7e]/g, "?"), pairs(answer.rawHeaders, name => !HOP.test(name)));
    answer.on("data", data => { size += data.length; if (size <= MAX_ANSWER) parts.push(data); });
    answer.on("end", () => tell({ type: "recorded", answer: { ...about, status: answer.statusCode, headers: answer.rawHeaders, size, ...(size <= MAX_ANSWER ? { body: Buffer.concat(parts).toString("base64") } : { problem: "is too large" }) } }));
    answer.on("error", () => { tell({ type: "recorded", answer: { ...about, problem: "broke off" } }); res.destroy(); });
    answer.pipe(res);
  });
  asked.on("error", error => {
    if (res.headersSent || res.destroyed) return res.destroy();
    tell({ type: "recorded", answer: { ...about, problem: `cannot be reached: ${error.code ?? error.message}` } });
    res.writeHead(502, { "Content-Type": "text/plain" }).end(`tinydock record: ${error.message}\n`);
  });
  res.on("close", () => { if (!res.writableFinished) asked.destroy(); });
  req.on("error", () => asked.destroy());
  req.pipe(asked);
});
through.on("clientError", (_, socket) => socket.destroy());
// WebSockets work, but are not recorded.
through.on("upgrade", (req, socket, head) => {
  const { asked } = ask(req, req.rawHeaders);
  asked.on("upgrade", (answer, real, rest) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${pairs(answer.rawHeaders, () => true).map((one, i) => one + (i % 2 ? "\r\n" : ": ")).join("")}\r\n`);
    if (rest.length) socket.write(rest);
    if (head.length) real.write(head);
    for (const [from, to] of [[socket, real], [real, socket]]) from.on("error", () => to.destroy()).on("close", () => to.destroy()).pipe(to);
  });
  asked.on("response", answer => { answer.resume(); socket.destroy(); });
  asked.on("error", () => socket.destroy());
  socket.on("error", () => asked.destroy());
  asked.end();
});

const web = http.createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => {
  const { secure, ...place } = places.get(req.socket) ?? {}, begin = performance.now();
  const record = entry({ protocol: secure ? "https" : "http", ...place }), sent = [];
  let size = 0;
  Object.assign(record.one, { method: req.method, path: req.url, headers: req.rawHeaders });
  const site = /^([\w.-]+)(:\d+)?$/.exec(req.headers.host ?? "")?.[1];
  if (site) record.one.host = site.toLowerCase();
  req.on("data", data => { record.add(data); if ((size += data.length) <= MAX_DATA) sent.push(data); });
  req.on("error", () => record.send());
  // Not "gets 200": the program did not wait for it.
  res.on("close", () => {
    if (res.writableFinished || record.one.note === "is broken off") return;
    delete record.one.status;
    record.one.note = `hangs up after ${((performance.now() - begin) / 1000).toFixed(1)} s, before an answer`;
    record.send();
  });
  req.on("end", () => {
    const heads = req.rawHeaders.map((one, i) => one + (i % 2 ? "\n" : ": ")).join("");
    const mock = answerOf(secure, req.method, record.one, req.url, req.headers, `${heads}\n${Buffer.concat(sent).toString("utf8")}`);
    const { status = mode === "all" ? 200 : 404, headers, body, delay, fail } = mock?.answer ?? {};
    Object.assign(record.one, mock && { mock: mock.key, ...(mock.again && { again: true }), ...(delay && { delay }) }, fail ? { note: fail === "hang" ? "gets no answer" : "is broken off" } : { status });
    if (!mock && mode !== "all") record.one.note = "has no answer in the file";
    record.send();
    if (!mock && mode !== "all") return res.writeHead(404, { "Content-Type": "text/plain" }).end("tinydock: the --mock file has no answer for this\n");
    if (!mock) return res.writeHead(200, { "Content-Type": "text/plain" }).end("ok\n");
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

if (mode !== "off") begin();
