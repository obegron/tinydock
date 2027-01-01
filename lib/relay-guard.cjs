// Preloaded into the rootlessRelay child. Its servers listen on ports of this computer that
// every web page in a browser can try as well. Pages may use the published ports of
// containers, but neither the network of the VMs nor a port that leads to Docker's API.
"use strict";
const net = require("node:net");
const http = require("node:http");
const WebSocket = require(require.resolve("ws", { paths: [require.resolve("rootlessrelay")] }));

// Browsers always say which page opens a WebSocket. The emulator has none to name.
const { shouldHandle } = WebSocket.Server.prototype;
WebSocket.Server.prototype.shouldHandle = function (req) { return req.headers.origin === undefined && shouldHandle.call(this, req); };

const LONGEST = 2 ** 20; // of the head of a request, as in Docker
const ports = new Set(); // that lead to Docker's API, or to the relay's own, which can open such a port
const rules = import("./api-guard.mjs");

process.on("message", message => {
  if (message?.type !== "guard") return;
  if (message.on) ports.add(message.port); else ports.delete(message.port);
});

// Each connection from a VM to somewhere is a socket here. Programs need hundreds at most.
const MOST = 8192, { connect } = net.Socket.prototype;
let open = 0, said = false;
net.Socket.prototype.connect = function (...args) {
  if (open >= MOST) {
    if (!said) console.error(`[tinydock] the VMs have ${MOST} open connections, so new ones are refused`);
    said = true;
    process.nextTick(() => this.destroy(Object.assign(new Error("too many connections"), { code: "ECONNREFUSED" })));
    return this;
  }
  open++;
  this.once("close", () => { open--; if (open < MOST / 2) said = false; });
  return connect.apply(this, args);
};

function headersOf(head) {
  const headers = {};
  for (const line of head.split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] ??= line.slice(colon + 1).trim();
  }
  return headers;
}

const { emit } = net.Server.prototype;
net.Server.prototype.emit = function (event, socket, ...more) {
  const at = (event === "connection" || event === "request") && ports.size ? this.address() : undefined;
  if (!ports.has(at?.port)) return emit.call(this, event, socket, ...more);
  // The relay's own HTTP servers read a connection themselves, so each of their requests is checked.
  if (this instanceof http.Server) {
    if (event !== "request") return emit.call(this, event, socket, ...more);
    const [req, [res]] = [socket, more];
    rules.then(({ refusal }) => {
      const message = refusal(req, at.address);
      if (!message) return emit.call(this, event, req, res);
      res.writeHead(403, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify({ message }));
    });
    return true;
  }
  // The first request of a connection is enough: a browser shares none with other programs.
  let head = Buffer.alloc(0);
  const close = () => socket.destroy();
  const read = async data => {
    head = Buffer.concat([head, data]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0 && head.length < LONGEST) return;
    socket.pause();
    socket.off("data", read);
    const message = end < 0 ? "tinydock: the head of the request is too long" : (await rules).refusal({ headers: headersOf(head.toString("latin1", 0, end)) }, at.address);
    if (message) {
      const body = JSON.stringify({ message });
      return socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, close);
    }
    socket.off("end", close);
    if (socket.destroyed) return;
    socket.unshift(head);
    emit.call(this, event, socket, ...more);
    socket.off("error", close);
  };
  socket.on("error", close).on("end", close).on("data", read);
  return true;
};
