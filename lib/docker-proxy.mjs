// Docker API front end on the host. Streams everything to the VM's dockerd
// (through the relay forward), but answers image pulls with the host-side
// fast pull when it can.
import http from "node:http";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import { fastPull, decodeRegistryAuth } from "./fast-pull.mjs";
import { guard } from "./api-guard.mjs";
import { allowSlowStart } from "./health.mjs";
import { Polling } from "./polling.mjs";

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

// Docker removes a --rm container that fails to start, and docker run waits
// for that. When the start is refused here, Docker never sees it.
export async function removeRefused(docker, id) {
  const path = `/containers/${encodeURIComponent(id)}`;
  const { json } = await docker("GET", path + "/json");
  if (json?.HostConfig?.AutoRemove) await docker("DELETE", path);
}

// Passes the head of an answer on. Node reads status lines that it refuses to write, and root
// in the VM can send any.
export function passHead(res, { statusCode, statusMessage, headers }) {
  res.writeHead(statusCode < 200 ? 502 : statusCode, statusMessage.replace(/[^\x20-\x7e]/g, "?"), headers);
}

// seen gets the JSON of the answer.
function passthrough(req, res, upstreamPort, head, log, seen) {
  const t0 = Date.now();
  const up = http.request({
    host: "127.0.0.1", port: upstreamPort, method: req.method, path: req.url,
    headers: req.headers,
  }, (ur) => {
    log?.(`${req.method} ${req.url} -> ${ur.statusCode} (${Date.now() - t0} ms)`);
    passHead(res, ur);
    // Send headers now: `docker run` waits for the headers of its
    // /wait?condition=next-exit call (body comes at exit) before it starts the container.
    res.flushHeaders();
    if (seen) {
      let text = "";
      ur.on("data", data => { text += data; }).on("end", () => { try { seen(JSON.parse(text)); } catch {} });
    }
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

// Emits "pull" with a copy of every progress event sent to the client:
// { id, reference, event } and at the end { id, reference, end: true }.
let pulls = 0;
export function watchPull(server, res, query) {
  if (!server.listenerCount("pull")) return;
  const id = ++pulls, image = query.get("fromImage").replace(/^docker\.io\/(library\/)?/, ""), tag = query.get("tag");
  const reference = !tag ? image : image + (tag.includes(":") ? "@" : ":") + tag;
  const decoder = new StringDecoder("utf8");
  const { write, end } = res;
  let buffer = "", closed = false;
  function copy(chunk) {
    if (closed || !chunk || typeof chunk === "function") return;
    const lines = (buffer + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split("\n");
    buffer = lines.pop().slice(0, 65536);
    for (const line of lines) forward(line);
  }
  function forward(line) {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    server.emit("pull", { id, reference, event });
  }
  res.write = function (chunk, ...rest) { copy(chunk); return write.call(this, chunk, ...rest); };
  res.end = function (chunk, ...rest) { copy(chunk); return end.call(this, chunk, ...rest); };
  res.once("close", () => {
    forward(buffer);
    closed = true;
    server.emit("pull", { id, reference, end: true, complete: res.writableFinished });
  });
}

// The answer to a pull. Like Docker, it says 200 only when something is really
// being pulled. Testcontainers does not read errors that come after that.
export function pullAnswer(res) {
  const held = [];
  let open = false;
  const answer = {
    line(text) { if (open) res.write(text + "\r\n"); else held.push(text); },
    // Without open, the event waits until it is clear that the pull works.
    emit(event, { open: now = true } = {}) {
      answer.line(JSON.stringify(event));
      if (now) answer.open();
    },
    open() {
      if (open) return;
      open = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      for (const text of held) res.write(text + "\r\n");
    },
    fail(message, status = 500) {
      if (open) {
        answer.emit({ error: message, errorDetail: { message } });
        return res.end();
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message }));
    },
  };
  return answer;
}

export async function exposedPorts(docker, image) {
  const { status, json } = await docker("GET", `/images/${encodeURIComponent(image)}/json`);
  return status === 200 ? Object.keys(json?.Config?.ExposedPorts ?? {}) : []; // without the image, the client pulls it and asks again
}

// An answer that can be silent for hours, such as the logs of a quiet container. fetch()
// gives up after 5 minutes without a word.
export const dockerStream = options => new Promise((resolve, reject) => http.request({ host: "127.0.0.1", agent: false, ...options }, resolve).on("error", reject).end());

// An upload, such as a large docker load, may take longer than the 5 minutes that Node allows.
export const dockerServer = handler => http.createServer({ requestTimeout: 0 }, handler);

export function startDockerProxy({ listenPort, listenHost, upstreamPort, vm, fastPullEnabled, cacheDir, log, say, checkPorts, choosePorts, mapMounts, change, gate }) {
  const docker = dockerClient(upstreamPort), polling = new Polling();

  async function handle(req, res) {
    await gate?.enter(req, res);
    if (vm?.paused) {
      req.resume();
      res.writeHead(503, { "Content-Type": "application/json", Connection: "close" });
      return res.end(JSON.stringify({ message: "tinydock: the VM is paused. Continue with tinydock resume" }));
    }
    const u = new URL(req.url, "http://x");
    const isPull = req.method === "POST" && /^(\/v[\d.]+)?\/images\/create$/.test(u.pathname) &&
      u.searchParams.get("fromImage") && !u.searchParams.get("fromSrc");
    const platform = u.searchParams.get("platform");
    // Docker's own events report a pull only once it is complete. Tell the
    // dashboard about pulls from other clients. It follows its own already.
    if (isPull && !req.headers["x-tinydock-dashboard"]) watchPull(server, res, u.searchParams);
    if (!isPull || !fastPullEnabled || (platform && platform !== "linux/amd64")) {
      log?.(`${req.method} ${req.url} ...`);
      // Docker in the VM cannot know that a program on the host has the port.
      const start = req.method === "POST" && /^(?:\/v[\d.]+)?\/containers\/([^/]+)\/start$/.exec(u.pathname);
      const problem = start && await checkPorts?.(decodeURIComponent(start[1])).catch(() => null);
      if (problem) {
        req.resume();
        await removeRefused(docker, decodeURIComponent(start[1])).catch(() => {});
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ message: problem }));
      }
      if (req.method === "POST" && /^(\/v[\d.]+)?\/containers\/create$/.test(u.pathname)) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body = Buffer.concat(chunks), refused;
        try {
          const config = JSON.parse(body);
          refused = mapMounts?.(config);
          allowSlowStart(config);
          change?.(config);
          await choosePorts?.(config, image => exposedPorts(docker, image));
          body = Buffer.from(JSON.stringify(config));
        } catch {} // Docker reports what is wrong with it.
        if (refused) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ message: refused }));
        }
        delete req.headers["transfer-encoding"];
        req.headers["content-length"] = body.length;
        return passthrough(req, res, upstreamPort, body, log);
      }
      const [, container] = (req.method === "POST" && /^(?:\/v[\d.]+)?\/containers\/([^/]+)\/exec$/.exec(u.pathname)) || [];
      if (container) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        await polling.before(container, body);
        delete req.headers["transfer-encoding"];
        req.headers["content-length"] = body.length;
        return passthrough(req, res, upstreamPort, body, log, ({ Id }) => polling.created(container, body, Id));
      }
      const [, exec] = (req.method === "GET" && /^(?:\/v[\d.]+)?\/exec\/([^/]+)\/json$/.exec(u.pathname)) || [];
      passthrough(req, res, upstreamPort, null, log, exec && (state => polling.inspected(exec, state)));
      return;
    }
    // Drain the (empty) request body first.
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    const answer = pullAnswer(res);
    const t0 = Date.now();
    // Ctrl-C in the docker command closes the connection. An import that has
    // already begun in the VM still completes there.
    const cancel = new AbortController();
    // Testcontainers and Compose pull without a word, and then nothing seems to happen.
    const image = [u.searchParams.get("fromImage").replace(/^docker\.io\/(library\/)?/, ""), u.searchParams.get("tag")].filter(Boolean).join(":");
    let told;
    const quiet = say && setTimeout(() => { told = true; say(`pulling ${image}`); }, 2000);
    res.once("close", () => { clearTimeout(quiet); if (told && res.writableFinished) say(`the pull of ${image} took ${((Date.now() - t0) / 1000).toFixed(0)} s`); });
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    try {
      await fastPull({
        fromImage: u.searchParams.get("fromImage"),
        tag: u.searchParams.get("tag"),
        auth: decodeRegistryAuth(req.headers["x-registry-auth"]),
        vm, docker, emit: answer.emit, cacheDir, signal: cancel.signal,
      });
      log?.(`fast pull ${u.searchParams.get("fromImage")}:${u.searchParams.get("tag") || ""} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      res.end();
    } catch (e) {
      if (cancel.signal.aborted) return log?.("pull cancelled by the client");
      log?.(`fast pull failed (${e.message}); pulling inside the VM`);
      answer.emit({ status: `tinydock: host pull failed (${e.message}), pulling inside the VM` }, { open: false });
      const up = http.request({
        host: "127.0.0.1", port: upstreamPort, method: "POST", path: req.url, headers: req.headers, signal: cancel.signal,
      }, async (ur) => {
        if (ur.statusCode < 300) {
          answer.open();
          return ur.on("error", () => res.destroy()).pipe(res);
        }
        let text = "", message;
        try { for await (const chunk of ur) text += chunk; } catch {}
        try { ({ message } = JSON.parse(text)); } catch {}
        answer.fail(message || `Docker returned ${ur.statusCode}`, ur.statusCode);
      });
      up.on("error", (err) => { if (!cancel.signal.aborted) answer.fail(err.message); });
      up.end(body);
    }
  }
  const server = dockerServer((req, res) => handle(req, res).catch(error => {
    log?.(`${req.method} ${req.url} -> ${error.message}`);
    if (res.headersSent) return res.destroy();
    res.writeHead(error instanceof TypeError || error instanceof URIError ? 400 : 500, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify({ message: `tinydock: ${error.message}` }));
  }));

  // attach / exec start / build sessions: hijacked raw streams.
  server.on("upgrade", async (req, socket, head) => {
    log?.(`${req.method} ${req.url} (upgrade)`);
    let up;
    const close = () => { up?.destroy(); socket.destroy(); };
    socket.on("error", close); // before the first wait, in which the client can leave
    await gate?.enter(req);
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
    if (socket.destroyed) return;
    up = net.connect(upstreamPort, "127.0.0.1", () => {
      let h = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(h + "\r\n");
      if (body.length) up.write(body);
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", close);
  });

  server.keepAliveTimeout = 60000;
  guard(server, listenHost);
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(listenPort, listenHost, () => resolve(server));
  });
}
