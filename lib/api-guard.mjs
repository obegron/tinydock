// The Docker API has no password. Programs on this computer may use it, but a
// web page that somebody opens in a browser may not: it can send requests to
// 127.0.0.1, or give its own name that address (DNS rebinding).
import net from "node:net";

export const isLoopback = address => /^127\./.test(address) || address === "::1" || /(^|\.)localhost$/i.test(address);

// Says why a request is refused, or returns undefined. Without listenHost, every name is good.
// Other computers can have any name for an address that is open to them. There, only browsers
// are refused: they always send Accept-Language, and a page can change it but not take it away.
export function refusal({ headers }, listenHost) {
  const site = headers["sec-fetch-site"];
  if (headers.origin !== undefined || (site && site !== "none" && site !== "same-origin")) {
    return "tinydock: web pages cannot use the Docker API";
  }
  const name = (headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!listenHost || !name || net.isIP(name) || isLoopback(name) || name === listenHost) return;
  if (!isLoopback(listenHost)) {
    if (name.includes(".") && headers["accept-language"] !== undefined) return `tinydock: a browser cannot use the Docker API with the name ${name}. Use the address`;
  } else {
    return `tinydock: the Docker API is only for this computer, and does not answer to the name ${name}. Use 127.0.0.1 or localhost`;
  }
}

// Puts the check in front of a server's own handlers. A cluster's containers reach the same
// server by another way (a socket in the VM), and can use any name for it.
export function guard(server, listenHost) {
  const direct = req => req.socket.localPort === server.address()?.port;
  for (const [event, answer] of Object.entries({
    request: (res, body) => res.writeHead(403, { "Content-Type": "application/json", Connection: "close" }).end(body),
    upgrade: (socket, body) => {
      socket.on("error", () => {});
      socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    },
  })) {
    const handlers = server.listeners(event);
    server.removeAllListeners(event);
    server.on(event, (req, to, ...rest) => {
      const message = refusal(req, direct(req) ? listenHost : undefined);
      if (message) return answer(to, JSON.stringify({ message }));
      for (const handler of handlers) handler.call(server, req, to, ...rest);
    });
  }
  return server;
}

// For a start with an address that other computers can reach.
export const openWarning = address => isLoopback(address) ? undefined
  : `warning: the Docker API at ${address} has no password. Everyone who can reach it controls the VM and can change files in the --share folder`;
