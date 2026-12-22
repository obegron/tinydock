// One Docker API for several VMs that are joined in a Docker swarm. Swarm only
// places its own services, so this picks the VM for each new container. Every
// later request goes to the VM that has the container. New networks become
// attachable overlay networks, which reach across the VMs.
import http from "node:http";
import net from "node:net";
import { dockerClient } from "../docker-proxy.mjs";
import { fastPull, decodeRegistryAuth } from "../fast-pull.mjs";

const json = { "Content-Type": "application/json" };

// nodes: [{ port, vm }], where port is a VM's Docker API on this computer. The
// first one is the swarm manager.
export async function startClusterProxy({ nodes, host = "127.0.0.1", port = 0, cacheDir, log = () => {} }) {
  const [manager] = nodes;
  for (const node of nodes) Object.assign(node, { docker: dockerClient(node.port), creating: 0 });
  const execs = new Map(); // exec ID -> node
  const volumes = new Map(); // volume name -> the node whose containers use it
  const copies = new Map(); // image copies that are under way
  let placing = Promise.resolve();

  const all = request => Promise.all(nodes.map(request));
  for (const [i, { json: list }] of (await all(node => node.docker("GET", "/containers/json?all=1"))).entries()) {
    for (const { Type, Name } of (list ?? []).flatMap(({ Mounts }) => Mounts ?? [])) if (Type === "volume") volumes.set(Name, nodes[i]);
  }

  // A name or ID can be reused after a removal, so ask every time.
  async function containerNode(ref) {
    if (nodes.length === 1) return manager;
    const found = await all(node => node.docker("GET", `/containers/${encodeURIComponent(ref)}/json`));
    return nodes[found.findIndex(({ status }) => status === 200)];
  }

  // Containers that share a volume, a network namespace or a VM directory must
  // be on the same VM.
  async function place({ HostConfig = {} }, name) {
    if (nodes.length === 1) return manager;
    // Docker on that VM then reports the name conflict.
    const existing = name && await containerNode(name);
    if (existing) return existing;
    const names = [...(HostConfig.Binds ?? []).map(bind => bind.split(":")[0]),
      ...(HostConfig.Mounts ?? []).filter(({ Type }) => Type === "volume").map(({ Source }) => Source)]
      .filter(source => source && !source.startsWith("/"));
    const paths = [...(HostConfig.Binds ?? []).map(bind => bind.split(":")[0]),
      ...(HostConfig.Mounts ?? []).filter(({ Type }) => Type === "bind").map(({ Source }) => Source)]
      .filter(source => source?.startsWith("/"));
    const others = [...(HostConfig.VolumesFrom ?? []).map(from => from.split(":")[0]),
      ...["NetworkMode", "PidMode", "IpcMode"].map(mode => /^container:(.+)/.exec(HostConfig[mode])?.[1]),
      ...(HostConfig.Links ?? []).map(link => link.split(":")[0])].filter(Boolean);
    const required = new Set((await Promise.all(others.map(containerNode))).filter(Boolean));
    for (const volume of names) if (volumes.has(volume)) required.add(volumes.get(volume));
    if (paths.length) required.add(manager);
    if (required.size > 1) throw new Error("tinydock: this container shares volumes or namespaces with containers on different VMs");
    let [node] = required;
    if (!node) {
      // Containers that were just created count too: compose starts them later.
      const loads = await all(async item => {
        const { json: list } = await item.docker("GET", `/containers/json?all=1&filters=${encodeURIComponent('{"status":["created","running","restarting"]}')}`);
        return (list?.length ?? 0) + item.creating;
      });
      node = nodes[loads.indexOf(Math.min(...loads))];
    }
    for (const volume of names) volumes.set(volume, node);
    return node;
  }

  // An image that was built, loaded or tagged on one VM.
  async function ensureImage(node, image) {
    const path = `/images/${encodeURIComponent(image)}`;
    const has = async item => (await item.docker("GET", path + "/json")).status === 200;
    if (await has(node)) return;
    const others = nodes.filter(other => other !== node);
    const source = others[(await Promise.all(others.map(has))).indexOf(true)];
    if (!source) return; // Docker reports the missing image, and the client pulls it.
    const key = `${nodes.indexOf(node)} ${image}`;
    if (!copies.has(key)) copies.set(key, copyImage(source, node, path).finally(() => copies.delete(key)));
    await copies.get(key);
    log(`copied image ${image} to VM ${nodes.indexOf(node) + 1}`);
  }

  function copyImage(source, target, path) {
    return new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: source.port, path: path + "/get" }, tar => {
        if (tar.statusCode !== 200) return reject(new Error(`Cannot export the image (HTTP ${tar.statusCode})`));
        const load = http.request({ host: "127.0.0.1", port: target.port, method: "POST", path: "/images/load?quiet=1",
          headers: { "Content-Type": "application/x-tar" } }, res => {
          let text = "";
          res.setEncoding("utf8").on("data", data => { text += data; }).on("error", reject)
            .on("end", () => res.statusCode === 200 && !text.includes('"error"') ? resolve() : reject(new Error("Cannot load the image: " + text)));
        });
        load.on("error", reject);
        tar.on("error", error => load.destroy(error)).pipe(load);
      }).on("error", reject);
    });
  }

  function forward(node, req, res, body, seen) {
    const headers = { ...req.headers };
    if (body) {
      delete headers["transfer-encoding"];
      headers["content-length"] = body.length;
    }
    const up = http.request({ host: "127.0.0.1", port: node.port, method: req.method, path: req.url, headers }, from => {
      res.writeHead(from.statusCode, from.statusMessage, from.headers);
      res.flushHeaders();
      if (seen) {
        let text = "";
        from.on("data", data => { text += data; }).on("end", () => { try { seen(JSON.parse(text)); } catch {} });
      }
      from.on("error", () => res.destroy()).pipe(res);
    });
    up.on("error", error => reply(res, 502, { message: `tinydock: VM unreachable: ${error.message}` }));
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    if (body) up.end(body);
    else req.pipe(up);
  }

  function reply(res, status, value) {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, json).end(status === 204 ? undefined : JSON.stringify(value));
  }

  // The same request on every VM. Reports the first error, if any.
  async function everywhere(req, res, path, body, combine = ([first]) => first.json) {
    const results = await all(node => node.docker(req.method, path, body));
    const failed = results.find(({ status }) => status >= 400);
    const result = failed ?? results[0];
    reply(res, result.status, failed ? failed.json : combine(results));
  }

  function mergeEvents(req, res) {
    res.writeHead(200, json);
    res.flushHeaders();
    let open = nodes.length;
    const streams = nodes.map(node => {
      const ended = () => { if (!--open) res.end(); };
      return http.get({ host: "127.0.0.1", port: node.port, path: req.url }, from => {
        let rest = "";
        from.setEncoding("utf8").on("data", data => {
          const lines = (rest + data).split("\n");
          rest = lines.pop();
          for (const line of lines) if (line.trim()) res.write(line + "\n");
        }).on("error", () => {}).on("close", ended);
      }).on("error", ended);
    });
    res.on("close", () => { for (const stream of streams) stream.destroy(); });
  }

  // Layers are downloaded once and unpacked in every VM.
  async function pull(req, res, query) {
    res.writeHead(200, json);
    const cancel = new AbortController();
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    const emit = event => { if (!cancel.signal.aborted) res.write(JSON.stringify(event) + "\r\n"); };
    try {
      const downloaded = Promise.withResolvers();
      const load = (node, options) => fastPull({ fromImage: query.get("fromImage"), tag: query.get("tag"),
        auth: decodeRegistryAuth(req.headers["x-registry-auth"]), vm: node.vm, docker: node.docker, cacheDir, signal: cancel.signal, ...options });
      const first = load(manager, { emit, detailed: true, onImport: downloaded.resolve });
      // Every VM unpacks on its own CPU core, so they can do it at the same time.
      const others = Promise.race([downloaded.promise, first]).then(() =>
        Promise.all(nodes.slice(1).map(node => load(node, { emit() {} }))));
      await Promise.all([first, others]);
    } catch ({ message }) { emit({ error: message, errorDetail: { message } }); }
    res.end();
  }

  // Overlay networks belong to the swarm, and only its manager can change them.
  function overlay(body) {
    const { Options, Scope, ...rest } = body;
    if (nodes.length === 1 || !["", "bridge", undefined].includes(body.Driver)) return body;
    return { ...rest, Driver: "overlay", Attachable: true, EnableIPv6: false };
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://docker");
    const [, version = "", path] = /^(\/v[\d.]+)?(\/.*)$/.exec(url.pathname);
    const [kind, id, action] = path.slice(1).split("/").map(decodeURIComponent);
    const { method } = req, target = `${method} ${path}`;
    async function body() {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    }

    if (target === "POST /containers/create") {
      const config = await body();
      // One at a time: compose creates its containers at the same moment, and
      // each choice depends on the ones before it.
      const placed = placing.then(async () => {
        const node = await place(config, url.searchParams.get("name"));
        node.creating++;
        return node;
      });
      placing = placed.catch(() => {});
      const node = await placed;
      res.once("close", () => { node.creating--; });
      await ensureImage(node, config.Image);
      log(`${url.searchParams.get("name") ?? config.Image} -> VM ${nodes.indexOf(node) + 1}`);
      return forward(node, req, res, Buffer.from(JSON.stringify(config)));
    }
    if (target === "GET /containers/json") {
      const limit = Number(url.searchParams.get("limit")) || Infinity;
      return everywhere(req, res, req.url, undefined, results =>
        results.flatMap(({ json: list }) => list).sort((a, b) => b.Created - a.Created).slice(0, limit));
    }
    if (kind === "containers" && action) {
      const node = await containerNode(id) ?? manager;
      return forward(node, req, res, undefined, action === "exec" ? ({ Id }) => execs.set(Id, node) : undefined);
    }
    if (kind === "containers" && method === "DELETE") return forward(await containerNode(id) ?? manager, req, res);
    if (kind === "exec") return forward(execs.get(id) ?? manager, req, res);
    if (kind === "events") return mergeEvents(req, res);
    if (target === "POST /images/create" && url.searchParams.get("fromImage")) return pull(req, res, url.searchParams);
    if (target === "GET /images/json") {
      return everywhere(req, res, req.url, undefined, results =>
        [...new Map(results.flatMap(({ json: list }) => list).map(image => [image.Id, image])).values()]);
    }
    // An image that only one VM has can still be inspected, tagged or removed.
    if (kind === "images" && id && !["load", "prune", "search", "get"].includes(id)) {
      const image = path.slice("/images/".length).replace(/\/(json|history|push|tag|get)$/, "");
      const has = await all(node => node.docker("GET", `/images/${image}/json`));
      const holders = nodes.filter((_, i) => has[i].status === 200);
      if (method === "DELETE") for (const node of holders.slice(1)) await node.docker("DELETE", req.url);
      return forward(holders[0] ?? manager, req, res);
    }
    if (target === "POST /networks/create") {
      return forward(manager, req, res, Buffer.from(JSON.stringify(overlay(await body()))));
    }
    if (kind === "networks" && ["connect", "disconnect"].includes(action)) {
      const config = await body();
      return forward(await containerNode(config.Container) ?? manager, req, res, Buffer.from(JSON.stringify(config)));
    }
    // A volume exists on every VM, but only the one in volumes has its data.
    if (target === "POST /volumes/create") {
      const config = await body();
      const first = await manager.docker(method, req.url, config);
      if (first.status < 300) {
        for (const node of nodes.slice(1)) await node.docker(method, req.url, { ...config, Name: first.json.Name });
      }
      return reply(res, first.status, first.json);
    }
    if (target === "GET /volumes") {
      return everywhere(req, res, req.url, undefined, results => ({ Warnings: null,
        Volumes: [...new Map(results.flatMap(({ json: { Volumes } }) => Volumes ?? []).map(volume => [volume.Name, volume])).values()] }));
    }
    if (kind === "volumes" && method === "DELETE") {
      const results = await all(node => node.docker(method, req.url));
      const failed = results.find(({ status }) => status >= 400 && status !== 404)
        ?? (results.every(({ status }) => status === 404) ? results[0] : undefined);
      if (!failed) volumes.delete(id);
      return reply(res, failed?.status ?? 204, failed?.json);
    }
    if (target === "GET /info") {
      const sum = (results, key) => results.reduce((total, { json: info }) => total + (info[key] ?? 0), 0);
      return everywhere(req, res, req.url, undefined, results => ({ ...results[0].json, ...Object.fromEntries(
        ["Containers", "ContainersRunning", "ContainersPaused", "ContainersStopped", "NCPU", "MemTotal"].map(key => [key, sum(results, key)])) }));
    }
    if (id === "prune" && kind !== "networks") {
      return everywhere(req, res, req.url, undefined, results => results.reduce((total, { json: part }) => {
        for (const [key, value] of Object.entries(part)) {
          if (Array.isArray(value)) total[key] = [...(total[key] ?? []), ...value];
          else total[key] = typeof value === "number" ? (total[key] ?? 0) + value : value;
        }
        return total;
      }, {}));
    }
    return forward(manager, req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => reply(res, 500, { message: error.message }));
  });

  // attach, exec start and build sessions switch to a raw stream.
  server.on("upgrade", async (req, socket, head) => {
    const close = () => { up?.destroy(); socket.destroy(); };
    let up;
    socket.on("error", close);
    try {
      const length = Number(req.headers["content-length"] || 0), chunks = [];
      if (length) for await (const chunk of req) chunks.push(chunk);
      const [, kind, id] = /^(?:\/v[\d.]+)?\/(containers|exec)\/([^/?]+)/.exec(req.url) ?? [];
      const node = (kind === "exec" ? execs.get(id) : kind && await containerNode(decodeURIComponent(id))) ?? manager;
      up = net.connect(node.port, "127.0.0.1", () => {
        let header = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) header += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        up.write(header + "\r\n");
        for (const chunk of [...chunks, head]) if (chunk.length) up.write(chunk);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on("error", close);
    } catch { close(); }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
