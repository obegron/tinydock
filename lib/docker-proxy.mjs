// Docker API front end on the host. Streams everything to the VM's dockerd
// (through the relay forward), but answers image pulls with the host-side
// fast pull when it can.
import http from "node:http";
import net from "node:net";
import { fastPull, decodeRegistryAuth } from "./fast-pull.mjs";

export function dockerClient(port) {
  return async function docker(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
}

function passthrough(req, res, upstreamPort, head, log) {
  const t0 = Date.now();
  const up = http.request({
    host: "127.0.0.1", port: upstreamPort, method: req.method, path: req.url,
    headers: req.headers,
  }, (ur) => {
    log?.(`${req.method} ${req.url} -> ${ur.statusCode} (${Date.now() - t0} ms)`);
    res.writeHead(ur.statusCode, ur.statusMessage, ur.headers);
    // Send headers now: `docker run` waits for the headers of its
    // /wait?condition=next-exit call (body comes at exit) before it starts the container.
    res.flushHeaders();
    ur.pipe(res);
  });
  up.on("error", (e) => {
    log?.(`${req.method} ${req.url} -> error ${e.message}`);
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: `tinydock: VM unreachable: ${e.message}` }));
  });
  if (head) up.end(head); else req.pipe(up);
}

export function startDockerProxy({ listenPort, listenHost, upstreamPort, vm, fastPullEnabled, cacheDir, log }) {
  const docker = dockerClient(upstreamPort);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const isPull = req.method === "POST" && /^(\/v[\d.]+)?\/images\/create$/.test(u.pathname) &&
      u.searchParams.get("fromImage") && !u.searchParams.get("fromSrc");
    const platform = u.searchParams.get("platform");
    if (!isPull || !fastPullEnabled || (platform && platform !== "linux/amd64")) {
      log?.(`${req.method} ${req.url} ...`);
      passthrough(req, res, upstreamPort, null, log);
      return;
    }
    // Drain the (empty) request body first.
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    res.writeHead(200, { "Content-Type": "application/json" });
    const emit = (o) => res.write(JSON.stringify(o) + "\r\n");
    const t0 = Date.now();
    try {
      await fastPull({
        fromImage: u.searchParams.get("fromImage"),
        tag: u.searchParams.get("tag"),
        auth: decodeRegistryAuth(req.headers["x-registry-auth"]),
        vm, docker, emit, cacheDir,
      });
      log?.(`fast pull ${u.searchParams.get("fromImage")}:${u.searchParams.get("tag") || ""} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      res.end();
    } catch (e) {
      log?.(`fast pull failed (${e.message}); pulling inside the VM`);
      emit({ status: `tinydock: host pull failed (${e.message}), pulling inside the VM` });
      const up = http.request({
        host: "127.0.0.1", port: upstreamPort, method: "POST", path: req.url, headers: req.headers,
      }, (ur) => ur.pipe(res));
      up.on("error", (err) => {
        emit({ error: err.message, errorDetail: { message: err.message } });
        res.end();
      });
      up.end(body);
    }
  });

  // attach / exec start / build sessions: hijacked raw streams.
  server.on("upgrade", async (req, socket, head) => {
    log?.(`${req.method} ${req.url} (upgrade)`);
    // Node parses a Content-Length body (e.g. exec start's JSON) as part of the
    // request; it arrives on `req`, not in `head`, and must be forwarded.
    let body = Buffer.alloc(0);
    if (Number(req.headers["content-length"] || 0) > 0 && !req.readableEnded) {
      const chunks = [];
      await new Promise((resolve) => {
        req.on("data", (c) => chunks.push(c));
        req.on("end", resolve);
        setTimeout(resolve, 2000);
      });
      body = Buffer.concat(chunks);
    }
    const up = net.connect(upstreamPort, "127.0.0.1", () => {
      let h = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(h + "\r\n");
      if (body.length) up.write(body);
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const close = () => { up.destroy(); socket.destroy(); };
    up.on("error", close);
    socket.on("error", close);
  });

  server.keepAliveTimeout = 60000;
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(listenPort, listenHost, () => resolve(server));
  });
}
