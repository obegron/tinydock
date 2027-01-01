// Routes HTTP requests by host name and path, as Kubernetes' Ingress objects
// say. It runs on this computer, so the VMs need no ingress controller.
import http from "node:http";
import { passHead } from "../docker-proxy.mjs";

// Browsers and most systems resolve every name under .localhost to this computer.
export function findBackend(ingresses, host, url) {
  const name = (host ?? "").replace(/:\d+$/, "").toLowerCase(), path = url.split("?")[0];
  let best, bestScore = -1;
  for (const { metadata, spec } of ingresses) {
    for (const rule of spec.rules ?? []) {
      const wanted = rule.host?.toLowerCase();
      // *.example.com stands for exactly one more label.
      const wildcard = wanted?.startsWith("*.");
      if (wanted && (wildcard ? name.slice(name.indexOf(".") + 1) !== wanted.slice(2) || !name.includes(".") : wanted !== name)) continue;
      for (const { path: prefix = "/", pathType, backend } of rule.http?.paths ?? []) {
        const base = prefix.replace(/\/+$/, "");
        if (pathType === "Exact" ? path !== prefix : path !== base && !path.startsWith(base + "/")) continue;
        const score = (wanted ? wildcard ? 1 : 2 : 0) * 1e6 + base.length * 2 + (pathType === "Exact" ? 1 : 0);
        if (score > bestScore) [best, bestScore] = [{ namespace: metadata.namespace, ...backend.service }, score];
      }
    }
    if (bestScore < 0 && spec.defaultBackend?.service) best ??= { namespace: metadata.namespace, ...spec.defaultBackend.service };
  }
  return best;
}

// lookup(host, url) gives { port } at the address upstream, { error } or undefined.
export async function startIngress({ port, lookup, upstream = "127.0.0.1" }) {
  // What is in the cluster can have any form, and must not end the cluster.
  const find = req => { try { return lookup(req.headers.host, req.url); } catch (error) { return { error: `cannot use the ingress: ${error.message}` }; } };
  function refuse(target) {
    return target ? [503, `tinydock: ${target.error}\n`] : [404, "tinydock: no ingress for this host and path\n"];
  }
  const headers = req => ({ ...req.headers, "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "http", "x-forwarded-host": req.headers.host ?? "" });
  const server = http.createServer((req, res) => {
    const target = find(req);
    if (!target?.port) {
      const [status, text] = refuse(target);
      return res.writeHead(status, { "Content-Type": "text/plain" }).end(text);
    }
    // A pod that stops can still get a request. Asking again is safe when
    // nothing has been answered and the request changes nothing.
    const safe = ["GET", "HEAD"].includes(req.method) && !req.headers["content-length"] && !req.headers["transfer-encoding"];
    let up, tries = safe ? 3 : 1;
    function ask() {
      // A new connection each time, so that Kubernetes can choose another pod.
      up = http.request({ agent: false, host: upstream, port: target.port, method: req.method, path: req.url, headers: headers(req) }, from => {
        passHead(res, from);
        res.flushHeaders();
        from.on("error", () => res.destroy()).pipe(res);
      });
      up.on("error", error => {
        if (res.headersSent || res.destroyed) return res.destroy();
        if (--tries) return setTimeout(() => res.destroyed || ask(), 250);
        res.writeHead(502, { "Content-Type": "text/plain" }).end(`tinydock: the service does not answer: ${error.message}\n`);
      });
      if (safe) up.end(); else req.pipe(up);
    }
    res.on("close", () => up.destroy());
    ask();
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const target = find(req);
    if (!target?.port) return socket.end(`HTTP/1.1 ${refuse(target)[0]} Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    const up = http.request({ host: upstream, port: target.port, method: req.method, path: req.url, headers: headers(req) });
    up.on("upgrade", (from, upstream, first) => {
      let text = `HTTP/1.1 101 ${from.statusMessage}\r\n`;
      for (let i = 0; i < from.rawHeaders.length; i += 2) text += `${from.rawHeaders[i]}: ${from.rawHeaders[i + 1]}\r\n`;
      socket.write(text + "\r\n");
      if (first.length) socket.write(first);
      if (head.length) upstream.write(head);
      upstream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.pipe(socket).pipe(upstream);
    });
    up.on("response", from => { from.resume(); socket.end(`HTTP/1.1 ${from.statusCode} ${from.statusMessage}\r\nConnection: close\r\n\r\n`); });
    up.on("error", () => socket.destroy());
    up.end();
  });
  const listen = port => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  // Another cluster may have the port already.
  await listen(port).catch(error => { if (!port || !["EADDRINUSE", "EACCES"].includes(error.code)) throw error; return listen(0); });
  return server;
}
