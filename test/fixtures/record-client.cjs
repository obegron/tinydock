// For test/record.test.mjs: the addresses 203.0.113.x are servers in this process, so
// that nothing leaves this computer.
const http = require("node:http"), https = require("node:https"), net = require("node:net"), tls = require("node:tls");

if (!process.send) process.exit(); // node --test also starts this file by itself
const { Certificates } = require("../../lib/sink-certificates.cjs");
const real = new Certificates(), ports = {}, connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  if (options.host?.startsWith("203.0.113.")) return connect.call(this, { host: "127.0.0.1", port: ports[options.host] ?? 1 });
  return connect.apply(this, args);
};
const send = process.send.bind(process);
let ca;
process.send = (message, ...rest) => { if (message.type === "sink-ready") ca = message.ca; return send(message, ...rest); };
require("../../lib/relay-sink.cjs");
// The relay trusts real servers by the list of Node.js. Here, that is the test's own.
const connectTls = tls.connect;
tls.connect = (options, ...rest) => connectTls({ ca: real.ca, ...options }, ...rest);

const answer = (req, res) => {
  let body = "";
  req.on("data", data => { body += data; }).on("end", () => { res.statusCode = req.method === "POST" ? 201 : 200; res.end(/POST|DELETE/.test(req.method) ? `${req.method} ${body}` : `GET ${req.url} ${req.headers["accept-encoding"] === undefined && req.headers["x-asked"] ? "identity" : "none"}`); });
};
const get = (host, address, path, { secure, method, body, trust, headers } = {}) => new Promise(resolve => {
  const req = (secure ? https : http).request({ agent: false, host: address, port: secure ? 443 : 80, servername: host, ca: trust, method, path, headers: { Host: host, ...headers } }, res => {
    let text = "";
    res.on("data", data => { text += data; }).on("end", () => resolve(`${res.statusCode} ${res.statusCode === 502 ? "" : text}`.trim()));
  }).on("error", error => resolve(error.code));
  req.end(body);
});
const listen = (server, address) => new Promise(resolve => server.listen(0, "127.0.0.1", () => { ports[address] = server.address().port; resolve(); }));

(async () => {
  const plain = http.createServer(answer).on("upgrade", (_, socket) => { socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"); socket.on("data", data => socket.end(data)); });
  const [cert] = [real.for("wanted.example")], other = real.for("other.example");
  await listen(plain, "203.0.113.1");
  await listen(https.createServer({ ...cert, SNICallback: (name, done) => done(null, tls.createSecureContext(name === "other.example" ? other : cert)) }, answer), "203.0.113.2");
  await listen(net.createServer(socket => socket.end("hello from the server")), "203.0.113.3");
  await listen(net.createServer(socket => socket.on("data", data => socket.end(`you said ${data}`))), "203.0.113.4");
  process.emit("message", { type: "record", on: true, ports: [], hosts: ["^wanted\\.example$"], id: "1" });

  const asked = { headers: { "Accept-Encoding": "gzip", "X-Asked": "1" } }, results = {};
  results.http = await get("wanted.example", "203.0.113.1", "/a", asked);
  results.post = await get("wanted.example", "203.0.113.1", "/up", { method: "POST", body: "body" });
  results.chunked = await get("wanted.example", "203.0.113.1", "/gone", { method: "DELETE", body: "these", headers: { "Transfer-Encoding": "chunked" } });
  results.secure = await get("wanted.example", "203.0.113.2", "/s", { ...asked, secure: true, trust: ca });
  results.unwanted = await get("other.example", "203.0.113.1", "/other");
  results.unwantedTls = await get("other.example", "203.0.113.2", "/t", { secure: true, trust: real.ca });
  const raw = (address, text) => new Promise(resolve => { let got = ""; const socket = net.connect({ host: address, port: 80 }, () => text && socket.write(text)).on("data", data => { got += data; }).on("end", () => resolve(got)).on("error", error => resolve(error.code)); });
  results.raw = await raw("203.0.113.3");
  results.echo = await raw("203.0.113.4", "hi");
  results.socket = await new Promise(resolve => http.request({ agent: false, host: "203.0.113.1", port: 80, headers: { Host: "wanted.example", Connection: "Upgrade", Upgrade: "x" } }).on("upgrade", (res, socket) => { socket.on("data", data => { resolve(`${res.statusCode} ${data}`); socket.destroy(); }).write("ping"); }).on("error", error => resolve(error.code)).end());
  results.down = await get("wanted.example", "203.0.113.9", "/down");
  process.emit("message", { type: "record", on: false, id: "2" });
  results.after = await get("wanted.example", "203.0.113.1", "/late");
  setTimeout(() => send({ results }, () => process.exit()), 200);
})();
