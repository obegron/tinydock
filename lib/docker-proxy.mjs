// Docker API front end on the host. Streams everything to the VM's dockerd
// (through the relay forward), but answers image pulls with the host-side
// fast pull when it can.
import http from "node:http";
import net from "node:net";
import { fastPull, decodeRegistryAuth } from "./fast-pull.mjs";

// Pass an http.Agent to control the connections: a snapshot save destroys
// its agent before capture, so no guest TCP connection outlives the pull.
export function dockerClient(port, agent) {
  return function docker(method, path, body, signal) {
    const data = body ? JSON.stringify(body) : undefined;
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method, path, agent, signal,
        headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {},
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on("error", reject);
      req.end(data);
    });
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
    // A long response, such as the body of /wait that only arrives when the
    // container exits, can lose its VM connection midway. End the client's
    // connection too, so the client reports an error instead of waiting.
    const broken = (why) => {
      if (res.writableFinished) return;
      log?.(`${req.method} ${req.url} -> upstream ${why}`);
      res.destroy();
    };
    ur.on("aborted", () => broken("closed early"));
    ur.on("error", (e) => broken(`error ${e.message}`));
  });
  up.on("error", (e) => {
    log?.(`${req.method} ${req.url} -> error ${e.message}`);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: `tinydock: VM unreachable: ${e.message}` }));
  });
  // A client that goes away should not leave the VM request running.
  res.on("close", () => { if (!res.writableFinished) up.destroy(); });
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
        vm, docker, emit, cacheDir, detailed: true,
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
