// For test/network-change.test.mjs: asks the relay's rules as they change.
const dgram = require("node:dgram"), net = require("node:net");

if (!process.send) process.exit(); // node --test also starts this file by itself
process.env.DNS_SERVER_IP = "9.9.9.9";
// Nothing of the test leaves this computer: these connections stay open, and go nowhere.
net.Socket.prototype.connect = function () { return this; };
require("../../lib/relay-sink.cjs");
const { Egress } = require("rootlessrelay/egress.js"), egress = new Egress();

const name = text => [...text.split(".").flatMap(part => [part.length, ...Buffer.from(part)]), 0, 0, 1, 0, 1];
const question = text => Buffer.from([1, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...name(text)]);
const answer = (text, address) => Buffer.from([1, 2, 129, 128, 0, 1, 0, 1, 0, 0, 0, 0, ...name(text), 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split(".").map(Number)]);
// The first packet of a connection, as it comes from the VM
const frame = (address, flags = 2) => {
  const all = Buffer.alloc(54);
  all.writeUInt16BE(0x0800, 12); all[14] = 0x45; all[23] = 6; all.set(address.split(".").map(Number), 30); all.writeUInt16BE(443, 36); all[47] = flags;
  return all;
};
const WebSocket = require(require.resolve("ws", { paths: [require.resolve("rootlessrelay")] }));
const heard = (...what) => { let came = false; WebSocket.prototype.emit.call({ __proto__: { }, _events: { __proto__: null, message: () => { came = true; } } }, "message", frame(...what), true); return came; };
let open;
process.on("message", async message => {
  if (message === "learn") { egress.learn(answer("pypi.org", "151.101.0.1")); process.send({ done: true }); }
  if (message === "ask") process.send({ allows: ["151.101.0.1", "203.0.113.8", "10.0.0.1", "127.0.0.1"].map(address => egress.allows(address, 443)), asks: ["pypi.org", "other.example"].map(one => egress.query(question(one), "9.9.9.9") === true) });
  if (message === "hear") process.send({ heard: [["151.101.0.1"], ["203.0.113.8"], ["203.0.113.8", 16], ["10.0.2.16"]].map(one => heard(...one)), known: egress.query(question("other.example"), "9.9.9.9").length > question("other.example").length });
  if (message === "udp") {
    const server = dgram.createSocket("udp4"), got = [], flow = dgram.createSocket("udp4");
    server.on("message", data => got.push(String(data)));
    await new Promise(resolve => server.bind(0, "127.0.0.1", resolve));
    const change = async mode => { process.emit("message", { type: "network", mode }); await new Promise(resolve => setTimeout(resolve, 100)); };
    flow.send(Buffer.from("before"), server.address().port, "127.0.0.1");
    await new Promise(resolve => setTimeout(resolve, 100));
    await change("all");
    flow.send(Buffer.from("after"), server.address().port, "127.0.0.1");
    await change("off");
    server.close(); flow.close();
    process.send({ udp: got });
  }
  if (message === "open") { open = net.connect({ host: "203.0.113.8", port: 443 }).on("error", () => {}); process.send({ done: true }); }
  if (message === "still") process.send({ destroyed: open.destroyed });
});
