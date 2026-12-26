// Like sink-client.cjs, for test/mock.test.mjs: asks once the answers are set.
const http = require("node:http"), https = require("node:https");

if (!process.send) process.exit(); // node --test also starts this file by itself
let ca;
const send = process.send.bind(process);
process.send = (message, ...rest) => {
  if (message.type === "sink-ready") ca = message.ca;
  if (message.type === "sink-rules-set") main();
  return send(message, ...rest);
};
process.env.TINYDOCK_SINK = "1";
require("../../lib/relay-sink.cjs");

const get = (url, method = "GET", ms = 5000, { headers, body } = {}) => new Promise(resolve => {
  const { protocol, hostname, port, pathname, search } = new URL(url), tls = protocol === "https:";
  const req = (tls ? https : http).request({ agent: false, host: "203.0.113.9", port: Number(port) || (tls ? 443 : 80), servername: hostname, ca, method, path: pathname + search, headers: { Host: hostname + (port && `:${port}`), ...headers } }, res => {
    let text = "";
    res.on("data", data => { text += data; }).on("end", () => { clearTimeout(timer); resolve(`${res.statusCode} ${res.headers["content-type"] ?? "-"} ${res.headers["x-a"] ?? "-"} ${text}`); });
  }).on("error", error => { clearTimeout(timer); resolve(error.code); });
  const timer = setTimeout(() => { resolve("no answer"); req.destroy(); }, ms);
  req.end(body);
});

async function main() {
  const results = {}, api = "https://api.example.com";
  results.users = await get(`${api}/users/1?x=y`);
  results.other = await get(`${api}/users/1`, "DELETE");
  results.plain = await get("http://api.example.com/users/1");
  for (const name of ["first", "second", "third"]) results[name] = await get(`${api}/charge`, "POST");
  results.query = await get("http://api.example.com/find?q=abc");
  results.all = await get("http://api.example.com/find?q=b");
  const begin = performance.now();
  results.slow = await get("https://slow.example.com/any");
  results.slowMs = performance.now() - begin;
  results.down = await get("https://down.example.com/");
  results.hang = await get("https://hang.example.com/", "GET", 400);
  results.port = await get("http://ports.example.com:8080/x");
  results.wrongPort = await get("http://ports.example.com/x");
  const pay = [];
  for (const [key, body] of [["a"], ["a"], ["a"], ["b"], ["c", "order-9"], ["d", "order-1"]]) pay.push((await get("https://pay.example.com/", "POST", 5000, { headers: { "Idempotency-Key": key }, body })).replace(/ \S+( charset=utf-8)? -/, "").trim());
  results.keys = pay.join(" ");
  results.gone = await get("https://slow.example.com/any", "GET", 100);
  setTimeout(() => send({ results }, () => process.exit()), 200);
}
