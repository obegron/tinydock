// For test/mock.test.mjs: only the hosts of the rules are answered, others are real.
const dgram = require("node:dgram"), http = require("node:http"), net = require("node:net");

if (!process.send) process.exit(); // node --test also starts this file by itself
process.env.TINYDOCK_SINK = "some";
process.env.EGRESS = "pypi.org";
process.env.DNS_SERVER_IP = "9.9.9.9";
const send = process.send.bind(process);
process.send = (message, ...rest) => { if (message.type === "sink-rules-set") main(); return send(message, ...rest); };
require("../../lib/relay-sink.cjs");
const { Egress } = require("rootlessrelay/egress.js"); // as the relay gets it

const question = name => Buffer.from([1, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...name.split(".").flatMap(part => [part.length, ...Buffer.from(part)]), 0, 0, 1, 0, 1]);
const get = (host, port, path, name = host) => new Promise(resolve => {
  http.get({ agent: false, host, port, path, headers: { Host: name } }, res => {
    let text = "";
    res.on("data", data => { text += data; }).on("end", () => resolve(`${res.statusCode} ${text.trim()}`));
  }).on("error", error => resolve(error.code));
});

async function main() {
  const results = {}, real = http.createServer((_, res) => res.end("real")).listen(0, "127.0.0.1", async () => {
    const { port } = real.address();
    results.real = await get("127.0.0.1", port, "/");
    // The DNS question of a host without an answer goes to its server, here this one.
    const server = dgram.createSocket("udp4").on("message", (_, from) => server.send("real answer", from.port, from.address)).bind(0, "127.0.0.1", () => {
      const ask = dgram.createSocket("udp4").on("message", data => { results.dns = data.toString(); ask.close(); server.close(); mocked(); });
      ask.send(question("other.example"), server.address().port, "127.0.0.1");
    });
  });
  async function mocked() {
    const address = await new Promise(resolve => {
      const ask = dgram.createSocket("udp4").on("message", data => { ask.close(); resolve([...data.subarray(-4)].join(".")); });
      ask.send(question("API.example"), 53, "192.0.2.1");
    });
    results.address = address;
    results.mock = await get(address, 80, "/a", "api.example");
    results.missing = await get(address, 80, "/b", "api.example");
    results.literal = await get("203.0.113.7", 80, "/");
    const egress = new Egress();
    results.allows = [egress.allows(address, 443), egress.allows("203.0.113.7", 80), egress.allows("203.0.113.8", 80)];
    results.asks = [egress.query(question("api.example"), "9.9.9.9") === true, egress.query(question("evil.example"), "9.9.9.9") === true, egress.query(question("pypi.org"), "9.9.9.9") === true];
    real.close();
    setTimeout(() => send({ results }, () => process.exit()), 200);
  }
}
