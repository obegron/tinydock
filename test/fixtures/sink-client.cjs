// Runs in a process with lib/relay-sink.cjs, in the place of the relay: whatever
// this connects to is the sink. Sends its results to test/sink.test.mjs.
const dgram = require("node:dgram"), http = require("node:http"), https = require("node:https"), net = require("node:net");

if (!process.send) process.exit(); // node --test also starts this file by itself
let ca;
const send = process.send.bind(process);
process.send = (message, ...rest) => { if (message.type === "sink-ready") ca = message.ca; return send(message, ...rest); };
process.env.TINYDOCK_SINK = "1";
process.env.HOST_PORTS = "5000:47611,2375:47612"; // a server of tinydock itself, for a cluster
require("../../lib/relay-sink.cjs");

const get = (options, body) => new Promise(resolve => {
  const req = (options.tls ? https : http).request({ agent: false, ...options }, res => {
    let text = "";
    res.on("data", data => { text += data; }).on("end", () => resolve(`${res.statusCode} ${text.trim()}`));
  }).on("error", error => resolve(error.code));
  req.end(body);
});
const raw = (port, ...lines) => new Promise(resolve => {
  let text = "";
  const socket = net.connect({ host: "203.0.113.9", port, allowHalfOpen: true }, () => { for (const line of lines) socket.write(line); if (port !== 25) socket.end(); });
  socket.on("data", data => { text += data; }).on("end", () => { socket.end(); resolve(text); }).on("error", error => resolve(error.message));
});
const ask = (name, server = "8.8.8.8") => new Promise(resolve => {
  const labels = name.split(".").flatMap(part => [part.length, ...Buffer.from(part)]);
  const socket = dgram.createSocket("udp4").on("message", (data, from) => { socket.close(); resolve(`${from.address} ${[...data.subarray(-4)].join(".")}`); });
  socket.send(Buffer.from([1, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]), 53, server);
});

(async () => {
  const results = {};
  // Nothing listens there, so an answer would be from the sink.
  results.own = await get({ host: "127.0.0.1", port: 47611, path: "/" });
  results.dns = await ask("api.example.com");
  results.again = await ask("API.example.com", "1.1.1.1");
  results.http = await get({ host: "198.18.0.1", port: 80, path: "/a?b=1", headers: { Host: "api.example.com" } });
  results.post = await get({ host: "203.0.113.9", port: 8080, method: "POST", path: "/up" }, "x".repeat(300000));
  results.https = await get({ tls: true, host: "198.18.0.1", port: 443, servername: "api.example.com", ca, path: "/secret", method: "POST", headers: { Host: "api.example.com" } }, "token=1");
  results.address = await get({ tls: true, host: "203.0.113.9", port: 8443, ca, path: "/" });
  results.untrusted = await get({ tls: true, host: "198.18.0.1", port: 443, servername: "api.example.com", path: "/" });
  results.raw = await raw(9999, "hello ", "raw\n");
  results.pieces = await raw(80, "GE", "T / HT", "TP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  results.silent = await raw(22);
  results.slow = await new Promise(resolve => {
    const socket = net.connect({ host: "203.0.113.9", port: 81 }, () => setTimeout(() => socket.write("GET /slow HTTP/1.1\r\nHost: y\r\nConnection: close\r\n\r\n"), 1300));
    socket.once("data", data => resolve(data.toString("latin1", 0, 15)));
  });
  results.mail = await raw(25, "EHLO me\r\nMAIL FROM:<a@b>\r\nDATA\r\nSubject: hi\r\n.\r\nQUIT\r\n");
  results.local = await get({ host: "127.0.0.1", port: 1, path: "/host" }); // not a service of this computer
  const udp = dgram.createSocket("udp4");
  udp.send(Buffer.from("one "), 5514, "192.0.2.10");
  udp.send(Buffer.from("two"), 5514, "192.0.2.10");
  try { net.connect({ path: "/tmp/x" }).on("error", error => { results.path = error.message; }); } catch (error) { results.path = error.message; }
  setTimeout(() => { send({ results }, () => process.exit()); }, 1300);
})();
