import { followPulls, imageAction, inspectImage, listImages } from "./images.mjs";
import { guestMetrics } from "./metrics.mjs";
import { connectPod } from "./pod.mjs";
import { connectContainer, containerAction, containerSettings, duplicateContainer } from "./container.mjs";
import { list } from "../snapshot/list.mjs";
import { Copies } from "../snapshot/copies.mjs";
import http from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";

const { resolve } = createRequire(import.meta.url);
const assets = new Map([
  ["/", new URL("index.html", import.meta.url)],
  ["/app.js", new URL("app.js", import.meta.url)],
  ["/style.css", new URL("style.css", import.meta.url)],
  ["/icon.svg", new URL("icon.svg", import.meta.url)],
  ["/xterm.js", resolve("@xterm/xterm")],
  ["/xterm.css", resolve("@xterm/xterm/css/xterm.css")],
  ["/fit.js", resolve("@xterm/addon-fit")],
  ["/unicode.js", resolve("@xterm/addon-unicode-graphemes")],
  ["/fonts/regular.woff2", new URL("fonts/JetBrainsMonoNLNerdFontMono-Regular.woff2", import.meta.url)],
  ["/fonts/bold.woff2", new URL("fonts/JetBrainsMonoNLNerdFontMono-Bold.woff2", import.meta.url)],
]);
const types = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

function publishedPorts(container, forwarding) {
  const ports = new Map();
  for (const p of container.Ports || []) {
    if (!p.PublicPort) continue;
    const label = `${p.PublicPort} → ${p.PrivatePort}/${p.Type}`;
    const rule = forwarding?.byContainer.get(container.Id)?.find(r => r.guestPort === p.PublicPort && r.proto === p.Type);
    let href;
    if (rule && p.Type === "tcp" && container.State === "running") {
      const host = forwarding.bind === "0.0.0.0" ? "127.0.0.1" : forwarding.bind === "::" ? "::1" : forwarding.bind;
      const scheme = [443, 8443].includes(p.PrivatePort) ? "https" : "http";
      href = `${scheme}://${host.includes(":") ? "[" + host + "]" : host}:${rule.port}/`;
    }
    const error = forwarding?.failed?.get(container.Id)?.get(`${p.PublicPort}/${p.Type}`);
    ports.set(label, { label, href, error });
  }
  return [...ports.values()];
}

async function containers(port, forwarding) {
  const response = await fetch(`http://127.0.0.1:${port}/containers/json?all=1`, {
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Docker request failed");
  return (await response.json()).map(c => ({
    id: c.Id, name: c.Names?.[0]?.replace(/^\//, "") || c.Id.slice(0, 12),
    image: c.Image, state: c.State, status: c.Status, vm: c.VM,
    ports: publishedPorts(c, forwarding),
  }));
}

// Together for the totals, and one by one, with null for a VM that is not
// running. CPU is the share of all cores.
function clusterUsage(slots) {
  const all = slots.filter(usage => usage !== null);
  if (all.some(usage => !usage)) return {};
  const total = key => all.reduce((sum, usage) => sum + usage[key], 0);
  const usage = Object.fromEntries(["memory", "memoryTotal", "rx", "tx", "rxRate", "txRate", "storage", "capacity"].map(key => [key, total(key)]));
  return { usage: { ...usage, cpu: total("cpu") / all.length }, vms: slots.map(usage => usage && { cpu: usage.cpu, memory: usage.memory, memoryTotal: usage.memoryTotal }) };
}

// vms has several VMs for a cluster, behind one Docker port. Later, setVM()
// changes one of them, and setCluster() gives the page control over them.
export async function startWeb({ vm, vms: initial = [vm], name, docker, mem, shutdown, snapshots = list, copies = new Copies() }) {
  const token = randomBytes(24).toString("hex");
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const server = http.createServer(async (req, res) => {
    if (req.headers.host !== host || req.method !== "GET") return res.writeHead(403).end();
    let file = assets.get(req.url);
    if (!file) return res.writeHead(404).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": types[path.extname(req.url)] || "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src ws://${host}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
      }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  const vms = [], metrics = []; // a VM that is shut down leaves an empty place
  const started = Date.now();
  let client, port, pending, forwarding, container, proxy, resendPulls, cluster, progress;
  // A slow pull must not block stopping a container, so each kind of
  // action has its own lock.
  const busy = { image: false, container: false, vm: false, workload: false };
  // Retain recent bytes so opening or refreshing the page includes the prompt.
  const consoles = [], outputs = [];
  let shown = 0, dimensions; // the VM on the page's terminal, and its size
  function setVM(i, item) {
    if (vms[i]) vms[i].off("console", outputs[i]);
    vms[i] = item;
    if (item) {
      consoles[i] = { history: [], size: 0 };
      metrics[i] = guestMetrics(item);
      item.on("console", outputs[i] = bytes => output(i, bytes));
    }
    if (i === shown && client?.readyState === WebSocket.OPEN) show(client, item ? i : 0);
  }
  function show(ws, i) {
    shown = i;
    ws.send(JSON.stringify({ type: "console", vm: shown }));
    ws.send(Buffer.concat(consoles[shown]?.history ?? []));
    if (dimensions) vms[shown]?.resize(...dimensions);
  }
  function output(i, bytes) {
    const item = consoles[i], { history } = item;
    history.push(bytes);
    item.size += bytes.length;
    if (item.size > 256 * 1024 || history.length > 2048) {
      const tail = Buffer.from(Buffer.concat(history).subarray(-128 * 1024));
      history.length = 0;
      history.push(tail);
      item.size = tail.length;
    }
    if (i === shown && client?.readyState === WebSocket.OPEN) {
      if (client.bufferedAmount > 4 * 1024 * 1024) client.terminate();
      else client.send(bytes);
    }
  }
  function sendCopies() {
    if (client?.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "copies", copies: copies.list() }));
  }
  copies.on("change", sendCopies);
  function vmAction({ action, id }) {
    if (action === "add") return cluster.add();
    if (["start", "stop"].includes(action) && Number.isInteger(id)) return cluster[action](id);
    throw new Error("Unknown VM action");
  }
  server.on("upgrade", (req, socket, head) => {
    const target = /^\/(logs|shell)\/([a-f0-9]{64}|pod\/[a-z0-9.-]+\/[a-z0-9.-]+)(\?timestamps=1)?$/.exec(req.url);
    if (req.headers.host !== host || req.headers.origin !== `http://${host}` ||
        (req.url !== "/console" && !(target && port && client?.readyState === WebSocket.OPEN)) || req.headers["sec-websocket-protocol"] !== token) {
      return socket.destroy();
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate());
      container?.close(1000, "Another console opened");
      if (target) {
        container = ws;
        const [, mode, id, timestamps] = target, options = { timestamps: !!timestamps };
        const opened = id.startsWith("pod/") ? connectPod(ws, cluster?.kubernetes, mode, id.slice(4), options) : connectContainer(ws, port, mode, id, options);
        opened.catch(() =>
          ws.close(1011, target[1] === "logs" ? "Logs unavailable" : "Shell unavailable. Check that the container is running."));
        return;
      }
      client?.close(4000, "Console opened in another tab");
      client = ws;
      ws.once("close", () => { if (client === ws) container?.close(); });
      shown = 0;
      ws.send(Buffer.concat(consoles[0]?.history ?? []));
      resendPulls?.();
      ws.on("message", async (bytes, binary) => {
        if (ws !== client || ws.readyState !== WebSocket.OPEN) return;
        // Ctrl+] and exit don't stop the VM from the browser. The page
        // sends an explicit shutdown after the user confirms.
        if (binary) return vms[shown]?.write(bytes);
        let message;
        try { message = JSON.parse(bytes); } catch { return ws.close(1007); }
        if (message?.type === "shutdown") {
          return shutdown?.(0);
        } else if (message?.type === "console") {
          if (!vms[message.vm]) return;
          show(ws, message.vm);
        } else if (message?.type === "copy") {
          if (message.action === "stop") return copies.stop(message.id);
          // Only what the list shows, not any folder.
          const known = message.action === "start" && await snapshots().catch(() => []);
          if (known && known.some(item => item.dir === message.dir && item.docker)) copies.start(message.dir);
        } else if (message?.type === "snapshots") {
          sendCopies();
          const reply = body => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "snapshots", ...body })); };
          try { reply({ snapshots: await snapshots() }); } catch (error) { reply({ error: error.message }); }
        } else if (message?.type === "inspect" && port) {
          const reply = body => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "inspect", id: message.id, ...body })); };
          try { reply({ image: await inspectImage(port, message.id) }); } catch (error) { reply({ error: error.message }); }
        } else if (message?.type === "settings" && port) {
          const reply = body => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "settings", id: message.id, ...body })); };
          try { reply({ settings: await containerSettings(port, message.id, forwarding) }); } catch (error) { reply({ error: error.message }); }
        } else if ((["image", "container"].includes(message?.type) || (message?.type === "vm" && cluster) || (message?.type === "workload" && cluster?.kubernetes)) && port) {
          // One action of each kind at a time. Replies use the request's
          // type and echo its id; pulls add a progress summary.
          const kind = message.type;
          const report = (text, done = false, error = false, progress, container) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: kind, id: message.id, action: message.action, text, done, error, progress, container }));
          };
          if (busy[kind]) return report(`Another ${kind} action is already running.`, true, true);
          busy[kind] = true;
          try {
            const result = kind === "vm" ? await vmAction(message) : kind === "workload" ? await cluster.kubernetes.workloadAction(message) : kind === "image"
              ? await imageAction(port, proxy, message, (text, progress) => report(text, false, false, progress), forwarding)
              : message.action === "duplicate" ? await duplicateContainer(port, message, forwarding)
              : await containerAction(port, message, forwarding);
            report(result.text ?? result, true, false, undefined, result.container);
          } catch (error) {
            report(error.message, true, true);
          } finally {
            busy[kind] = false;
          }
        } else if (message?.type === "resize") {
          const { cols, rows } = message;
          if ([cols, rows].every(n => Number.isInteger(n) && n > 0 && n <= 2000)) {
            dimensions = [cols, rows];
            vms[shown]?.resize(cols, rows);
          }
        } else if (message?.type === "status") {
          const info = vms[0]?.info;
          const running = i => !cluster || cluster.list()[i]?.state === "running";
          const state = { protocol: 9, name, started, mem, nodes: vms.length, slots: cluster?.list(), progress: port ? undefined : progress, k3s: !!cluster?.kubernetes, kube: message.list ? cluster?.kubernetes?.summary() : undefined, docker, ready: docker ? !!port : !!info,
            ip: info?.ip, storage: info?.data, version: info?.docker };
          const usage = vms.length && vms.every((item, i) => !running(i) || item.info) && message.list
            ? Promise.all(vms.map((_, i) => running(i) ? metrics[i]() : null)) : undefined;
          if (port && message.list && message.images) {
            try { state.images = await listImages(port); } catch { state.imageError = true; }
          } else if (port && message.list) {
            pending ??= containers(port, forwarding).finally(() => { pending = null; });
            try { state.containers = await pending; } catch { state.error = true; }
          }
          if (usage) {
            const all = await Promise.race([usage, new Promise(resolve => setTimeout(resolve, 1500))]);
            if (vms.length === 1) state.usage = all?.[0];
            else if (all) Object.assign(state, clusterUsage(all));
          }
          // Older pages render ports with Array.join(). Keep them readable
          // while a user finishes a session after updating the launcher.
          if (state.containers && !message.protocol) {
            state.containers = state.containers.map(c => ({ ...c, ports: c.ports.map(p => p.label) }));
          }
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(state));
        }
      });
    });
  });
  initial.forEach((item, i) => setVM(i, item));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${server.address().port}`;
  return {
    url: `http://${host}/#${token}`,
    setDockerPort(value, rules, server) { port = value; forwarding = rules; proxy = server;
      resendPulls = proxy?.on && followPulls(proxy, message => {
        if (client?.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
      });
    },
    setVM,
    setProgress(text) { progress = text; },
    setCluster(control) { cluster = control; },
    close() {
      copies.close();
      vms.forEach((item, i) => item?.off("console", outputs[i]));
      server.close();
      container?.close(1001, "VM shutting down");
      client?.close(1001, "VM shutting down");
      sockets.close();
    },
  };
}
