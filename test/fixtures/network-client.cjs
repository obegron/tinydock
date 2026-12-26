// For test/network-change.test.mjs: asks the relay's rules as they change.
const net = require("node:net");

if (!process.send) process.exit(); // node --test also starts this file by itself
process.env.DNS_SERVER_IP = "9.9.9.9";
// Nothing of the test leaves this computer: these connections stay open, and go nowhere.
net.Socket.prototype.connect = function () { return this; };
require("../../lib/relay-sink.cjs");
const { Egress } = require("rootlessrelay/egress.js"), egress = new Egress();

const name = text => [...text.split(".").flatMap(part => [part.length, ...Buffer.from(part)]), 0, 0, 1, 0, 1];
const question = text => Buffer.from([1, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...name(text)]);
const answer = (text, address) => Buffer.from([1, 2, 129, 128, 0, 1, 0, 1, 0, 0, 0, 0, ...name(text), 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split(".").map(Number)]);
let open;
process.on("message", async message => {
  if (message === "learn") { egress.learn(answer("pypi.org", "151.101.0.1")); process.send({ done: true }); }
  if (message === "ask") process.send({ allows: ["151.101.0.1", "203.0.113.8", "10.0.0.1", "127.0.0.1"].map(address => egress.allows(address, 443)), asks: ["pypi.org", "other.example"].map(one => egress.query(question(one), "9.9.9.9") === true) });
  if (message === "open") { open = net.connect({ host: "203.0.113.8", port: 443 }).on("error", () => {}); process.send({ done: true }); }
  if (message === "still") process.send({ destroyed: open.destroyed });
});
