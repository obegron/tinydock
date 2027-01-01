import http from "node:http";
import { WebSocket } from "ws";
import { dockerClient, dockerStream } from "../docker-proxy.mjs";
import { hostPortProblem } from "../autoforward.mjs";
import { copyBody, freePorts, readSettings } from "./settings.mjs";

// Only these fixed Docker operations are available on a container connection.
export async function connectContainer(ws, port, mode, id, { timestamps = false } = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  ws.once("close", () => controller.abort());
  function send(bytes) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) return ws.close(1013, "Output too fast. Reopen to retry.");
    ws.send(bytes);
  }
  async function request(path, body) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Docker request failed");
    }
    return response;
  }

  if (mode === "logs") {
    const base = `/containers/${id}`;
    const { Config } = await (await request(base + "/json")).json();
    const logs = await dockerStream({ port, signal, path: base + "/logs?stdout=1&stderr=1&tail=500&follow=1" + (timestamps ? "&timestamps=1" : "") });
    if (logs.statusCode !== 200) { logs.destroy(); throw new Error("Docker request failed"); }
    if (Config.Tty) {
      for await (const chunk of logs) send(chunk);
    } else {
      await readFrames(logs, send);
    }
    ws.close(1000, "End of logs");
    return;
  }

  const created = await request(`/containers/${id}/exec`, {
    Cmd: ["/bin/sh"], Env: ["TERM=xterm-256color", "COLORTERM=truecolor"],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true,
  });
  const { Id } = await created.json();
  if (!/^[a-f0-9]{64}$/.test(Id)) throw new Error("Invalid exec ID");
  const base = `/exec/${Id}`;
  const start = http.request({
    host: "127.0.0.1", port, path: base + "/start", method: "POST", signal,
    headers: { Connection: "Upgrade", Upgrade: "tcp", "Content-Type": "application/json" },
  });
  start.setTimeout(15000, () => start.destroy(new Error("Shell timed out")));
  start.on("error", () => ws.close(1011, "Could not start shell"));
  start.on("response", res => {
    res.resume();
    ws.close(1011, "Shell unavailable. Check that /bin/sh is installed.");
  });
  start.on("upgrade", (response, socket, head) => {
    socket.setTimeout(0);
    socket.on("error", () => ws.close(1011, "Shell disconnected"));
    socket.on("close", () => ws.close(1000, "Shell ended"));
    if (signal.aborted) return socket.destroy();
    ws.once("close", () => socket.destroy());
    ws.on("message", (data, binary) => {
      if (binary) {
        if (socket.writableLength > 1024 * 1024) return ws.close(1013, "Input too fast");
        socket.write(data);
        return;
      }
      let size;
      try { size = JSON.parse(data); } catch { return ws.close(1007); }
      const { cols, rows } = size || {};
      if ([cols, rows].every(n => Number.isInteger(n) && n > 0 && n <= 2000)) {
        request(`${base}/resize?h=${rows}&w=${cols}`, {}).catch(() => {});
      }
    });
    ws.send("ready");
    if (head.length) send(head);
    socket.on("data", send);
  });
  start.end(JSON.stringify({ Detach: false, Tty: true }));
}

// Without a TTY, Docker prefixes each stdout/stderr write with an 8-byte
// header. Both headers and payloads can straddle network chunks.
async function readFrames(stream, send) {
  const header = Buffer.alloc(8);
  let used = 0, remaining = 0;
  for await (let chunk of stream) {
    while (chunk.length) {
      if (!remaining) {
        const length = Math.min(8 - used, chunk.length);
        header.set(chunk.subarray(0, length), used);
        used += length;
        chunk = chunk.subarray(length);
        if (used === 8) {
          remaining = header.readUInt32BE(4);
          used = 0;
        }
      } else {
        const payload = chunk.subarray(0, remaining);
        send(payload);
        remaining -= payload.length;
        chunk = chunk.subarray(payload.length);
      }
    }
  }
}

// Fixed lifecycle actions for the dashboard. The container must still be
// the one the page listed, and removal never forces a running container.
export async function containerAction(port, { action, id }, forwarding) {
  if (!["stop", "start", "restart", "remove"].includes(action)) throw new Error("Unknown container action.");
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid container ID.");
  const docker = dockerClient(port);
  const inspect = await docker("GET", `/containers/${id}/json`, undefined, AbortSignal.timeout(10000));
  if (inspect.status === 404) throw new Error("The container no longer exists. Refresh the list.");
  if (inspect.status !== 200) throw new Error(inspect.json?.message || "Cannot inspect the container.");
  const name = inspect.json.Name?.replace(/^\//, "") || id.slice(0, 12);
  if (action === "remove" && inspect.json.State?.Running) throw new Error(`Stop ${name} before removing it.`);
  const problem = action === "start" && !inspect.json.State?.Running && await forwarding?.portProblem(id);
  if (problem) throw new Error(problem);
  const [method, path, verb] = {
    stop: ["POST", `/containers/${id}/stop?t=10`, "Stopped"],
    start: ["POST", `/containers/${id}/start`, "Started"],
    restart: ["POST", `/containers/${id}/restart?t=10`, "Restarted"],
    remove: ["DELETE", `/containers/${id}?v=false`, "Removed"],
  }[action];
  // Stopping waits up to 10 s for the process before Docker kills it.
  const { status, json } = await docker(method, path, undefined, AbortSignal.timeout(60000));
  if (status === 304) return `${name} was already ${action === "start" ? "running" : "stopped"}.`;
  if (status < 200 || status >= 300) throw new Error(json?.message || `Docker returned ${status}`);
  return `${verb} ${name}.`;
}

async function inspectForCopy(port, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid container ID.");
  const docker = dockerClient(port);
  async function request(method, path, body, allow = []) {
    const { status, json } = await docker(method, path, body, AbortSignal.timeout(60000));
    if (allow.includes(status)) return null;
    if (status < 200 || status >= 300) throw new Error(json?.message || `Docker returned ${status}`);
    return json;
  }
  const container = await request("GET", `/containers/${id}/json`, undefined, [404]);
  if (!container) throw new Error("The container no longer exists. Refresh the list.");
  // The image can be gone after a forced removal.
  const image = await request("GET", `/images/${encodeURIComponent(container.Image)}/json`, undefined, [404]);
  return { container, image, request };
}

// Host ports the original or another program uses move to the next free one.
export async function containerSettings(port, id, forwarding) {
  const { container, image, request } = await inspectForCopy(port, id);
  const used = new Set((await request("GET", "/containers/json")).flatMap(c => c.Ports || []).map(p => `${p.PublicPort}/${p.Type}`));
  const { bindings, moved } = await freePorts(container.HostConfig.PortBindings, async (p, proto) =>
    used.has(`${p}/${proto}`) || (forwarding && proto !== "sctp" && !!await hostPortProblem(p, proto, forwarding.bind)));
  return { ...readSettings({ ...container, HostConfig: { ...container.HostConfig, PortBindings: bindings } }, image), moved };
}

// Start a new container with the settings of an existing one and the form's
// changes. The original is not touched.
export async function duplicateContainer(port, message, forwarding) {
  const { container, image, request } = await inspectForCopy(port, message.id);
  const body = copyBody(container, image, message);
  return startNew(request, body, message.name, `with the settings of ${container.Name.replace(/^\//, "")}`, forwarding);
}

// If the start fails, for example on a port in use, the form stays open. The
// unused container is removed, so a retry can use the same name.
export async function startNew(request, body, name, origin, forwarding) {
  const { Id } = await request("POST", "/containers/create" + (name ? "?name=" + encodeURIComponent(name) : ""), body);
  if (!/^[a-f0-9]{64}$/.test(Id)) throw new Error("Missing container ID.");
  try {
    const problem = await forwarding?.portProblem(Id);
    if (problem) throw new Error(problem);
    await request("POST", `/containers/${Id}/start`);
  } catch (error) {
    await request("DELETE", `/containers/${Id}?v=true&force=true`).catch(() => {});
    const taken = /Bind for \S*:(\d+) failed: port is already allocated/.exec(error.message);
    if (taken) throw new Error(`Host port ${taken[1]} is already in use. Choose another host port.`);
    throw error;
  }
  return { text: `Started ${name || Id.slice(0, 12)} ${origin}`, container: Id };
}
