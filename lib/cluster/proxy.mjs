// One Docker API for several VMs that are joined in a Docker swarm. Swarm only
// places its own services, so this picks the VM for each new container. Every
// later request goes to the VM that has the container. New networks become
// attachable overlay networks, which reach across the VMs.
import { Polling } from "../polling.mjs";
import { guard } from "../api-guard.mjs";
import http from "node:http";
import net from "node:net";
import { dockerClient, dockerServer, passHead, removeRefused, watchPull, pullAnswer, exposedPorts } from "../docker-proxy.mjs";
import { fastPull, decodeRegistryAuth } from "../fast-pull.mjs";
import { dockerSocket } from "../host-paths.mjs";
import { allowSlowStart } from "../health.mjs";

// A new volume has no place yet: compose creates its volumes before it says
// which containers share them. It waits on the first VM with this label, and
// is created again on the VM of the first container that uses it. When that is the
// first VM, it stays as it is, as labels cannot change. A file beside its data then says so.
const unplaced = "io.tinydock.unplaced";
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`, placedFile = ({ Mountpoint }) => quoted(Mountpoint + "/../tinydock-placed");
function visible(volume) {
  if (!volume?.Labels || !(unplaced in volume.Labels)) return volume;
  const { [unplaced]: _, ...Labels } = volume.Labels;
  return { ...volume, Labels };
}

// The daemon's own socket knows only the containers of its VM. This one leads
// here (rootfs/init).
const API_SOCKET = "/run/tinydock/docker.sock";
function useApiSocket({ HostConfig }) {
  const change = source => dockerSocket.test(source) ? API_SOCKET : source;
  if (HostConfig?.Binds) HostConfig.Binds = HostConfig.Binds.map(bind => bind.replace(/^[^:]+/, change));
  for (const mount of HostConfig?.Mounts ?? []) if (mount.Type === "bind") mount.Source = change(mount.Source);
}

const json = { "Content-Type": "application/json" };

// nodes: [{ port, vm, forwards, number }], where port is a VM's Docker API on
// this computer. The first one is the swarm manager. The server has addNode()
// and removeNode() for later changes.
export async function startClusterProxy({ nodes: initial, host = "127.0.0.1", port = 0, cacheDir, mapMounts, change, choosePorts, gate, log = () => {} }) {
  const prepare = (node, i) => Object.assign(node, { number: node.number ?? i + 1, docker: dockerClient(node.port), creating: 0 });
  // Replaced and never changed in place, so a request that has begun keeps its list.
  let every = initial.map(prepare);
  const [manager] = every;
  // One that is paused gives no answer, like a machine that is lost.
  const awake = () => every.filter(({ vm }) => !vm?.paused);
  const away = new Map(); // VM that is shut down -> names of its containers and volumes, see namesOn
  const execs = new Map(); // exec ID -> node
  const polling = new Polling();
  const copies = new Map(); // image copies that are under way
  let placing = Promise.resolve();
  // What creates that are under way will make, until Docker has answered them
  const names = new Map(); // name of a container -> node
  const volumes = new Map(); // name of a volume -> { node, count, done, end }

  const all = (request, list = awake()) => Promise.all(list.map(request));

  // Its data comes back with that VM. A second one with the same name would
  // look like the data was lost.
  function refuseAway(kind, name) {
    for (const [number, names] of away) if (names?.[kind].has(name)) {
      throw new Error(`tinydock: ${kind} ${name} is on VM ${number}, which is shut down. Start that VM first: tinydock cluster start ${number}`);
    }
    for (const { number, vm, names } of every) if (vm?.paused && names?.[kind].has(name)) {
      throw new Error(`tinydock: ${kind} ${name} is on VM ${number}, which is paused. Continue with tinydock resume`);
    }
  }
  // Of a VM that is about to give no answer. One whose Docker has failed gives none already.
  // In turn, so that no others are on their way there. First those that Docker may not have yet.
  async function namesOn(node) {
    const coming = { container: [...names].flatMap(([name, on]) => on === node ? [name] : []), volume: [...volumes].flatMap(([name, one]) => one.node === node ? [name] : []) };
    const ask = path => node.docker("GET", path, undefined, AbortSignal.timeout(10000));
    const [containers, known] = await Promise.all([ask("/containers/json?all=1"), ask("/volumes")]);
    return { container: new Set([...coming.container, ...containers.json.flatMap(({ Names }) => Names.map(name => name.replace(/^\//, "")))]),
      volume: new Set([...coming.volume, ...(known.json.Volumes ?? []).map(({ Name }) => Name)]) };
  }

  // Asks all VMs for one thing. Only 404 means that a VM does not have it. failed: throws if one has given another answer.
  async function ask(path) {
    const list = awake(), answers = await all(node => node.docker("GET", path).catch(error => ({ status: 0, text: error.message })), list);
    const bad = answers.findIndex(({ status }) => status !== 200 && status !== 404);
    return { found: answers.flatMap(({ status, json }, i) => status === 200 ? [{ node: list[i], json }] : []), failed() {
      if (bad < 0) return;
      const { status, json, text } = answers[bad], reason = json?.message ?? text;
      // Docker on that VM says what is wrong with the request, such as an ID that is too short.
      throw status === 400 ? Object.assign(new Error(reason), { status }) : new Error(`tinydock: VM ${list[bad].number} cannot say whether it has that: ${reason}`);
    } };
  }

  // A name or ID can be reused after a removal, so ask every time.
  async function holdersOf(ref) {
    const { found, failed } = await ask(`/containers/${encodeURIComponent(ref)}/json`);
    return { found: found.map(({ node, json }) => ({ node, id: json.Id, exact: json.Id === ref || json.Name === `/${ref.replace(/^\//, "")}` })), failed };
  }
  const exactly = async ref => {
    const { found, failed } = await holdersOf(ref), exact = found.find(one => one.exact);
    if (!exact) failed();
    return exact;
  };
  // { node, id }, or undefined
  async function findContainer(ref) {
    const { found, failed } = await holdersOf(ref);
    // As in Docker, the beginning of an ID counts only if nothing has this name. Another VM can have that.
    const exact = found.find(one => one.exact);
    if (exact) return exact;
    // A VM that does not answer can have it, and then the beginning of an ID is the wrong one.
    failed();
    if (found.length > 1) throw Object.assign(new Error(`multiple IDs found with provided prefix: ${ref}`), { status: 400 });
    refuseAway("container", ref.replace(/^\//, ""));
    const unknown = every.find(({ vm, names }) => vm?.paused && !names)?.number ?? [...away].find(([, names]) => !names)?.[0];
    if (found.length && unknown) throw new Error(`tinydock: ${ref} is the beginning of an ID, but can also be a name on VM ${unknown}, which does not answer. Use the whole name or ID`);
    return found[0];
  }
  const containerNode = async ref => (await findContainer(ref))?.node;
  // Another container can get the name before the request is there, or an ID that begins with it. So it goes by the whole ID.
  const byId = (req, one) => {
    if (one && !new URL(req.url, "http://docker").searchParams.has("link")) req.url = req.url.replace(/^((?:\/v[\d.]+)?\/containers\/)[^/?]+/, (_, start) => start + encodeURIComponent(one.id));
    return one?.node ?? manager;
  };

  // Keeps others from choosing as if these did not exist yet. Returns what ends that, for when
  // Docker has answered: it goes on with a request whose client has left.
  function reserve(node, name, wanted = []) {
    if (name) names.set(name, node);
    for (const volume of wanted) {
      if (!volumes.has(volume)) {
        const { promise: done, resolve: end } = Promise.withResolvers();
        volumes.set(volume, { node, count: 0, done, end });
      }
      volumes.get(volume).count++;
    }
    return () => {
      if (name) names.delete(name);
      for (const volume of wanted) {
        const entry = volumes.get(volume);
        if (--entry.count) continue;
        volumes.delete(volume);
        entry.end();
      }
    };
  }
  function refuseTaken(name) {
    if (names.has(name)) throw Object.assign(new Error(`Conflict. The container name "/${name}" is already in use on VM ${names.get(name).number}`), { status: 409 });
  }

  // One at a time: compose sends its requests at the same moment, and each
  // choice depends on the ones before it.
  function inTurn(action) {
    const result = placing.then(action);
    placing = result.catch(() => {});
    return result;
  }

  // A volume exists on one VM only, so its data is never missed after a restart.
  async function findVolume(name) {
    const { found: [one], failed } = await ask(`/volumes/${encodeURIComponent(name)}`);
    if (!one) failed();
    return one && { node: one.node, volume: one.json };
  }

  // Whether no container has used it, so that it can go to another VM. One that was started inside the VM leaves only data.
  async function isWaiting({ node, volume }) {
    if (!(unplaced in (volume.Labels ?? {}))) return false;
    if (!node.vm || !volume.Mountpoint) return true;
    const { rc, output } = await node.vm.run(`if [ -e ${placedFile(volume)} ] || [ -n "$(ls -A ${quoted(volume.Mountpoint)})" ]; then echo placed; else echo waiting; fi`);
    if (rc !== 0) throw new Error(`tinydock: cannot look at volume ${volume.Name}: ${output}`);
    return output.trim() === "waiting";
  }

  async function placeVolume({ node: from, volume }, node) {
    const { Name, Driver, Options: DriverOpts, Labels } = visible(volume);
    if (from === node) {
      if (!node.vm || !volume.Mountpoint) return;
      const { rc, output } = await node.vm.run(`: >${placedFile(volume)}`);
      if (rc !== 0) throw new Error(`tinydock: cannot place volume ${Name}: ${output}`);
      return;
    }
    const remove = async from => {
      const removed = await from.docker("DELETE", `/volumes/${encodeURIComponent(Name)}`);
      if (removed.status >= 300) throw new Error(`tinydock: cannot place volume ${Name}: ${removed.text}`);
    };
    // The new one comes first, so a failure leaves the old one.
    const created = await node.docker("POST", "/volumes/create", { Name, Driver, DriverOpts, Labels });
    if (created.status >= 300) throw new Error(`tinydock: cannot place volume ${Name}: ${created.text}`);
    await remove(from).catch(async error => { await remove(node).catch(() => {}); throw error; });
  }

  // How busy a VM is, in containers that each keep its one core busy. Docker
  // does not tell what a new container will do, so it counts as one until the
  // load of the VM shows it.
  async function load(node) {
    const [{ json: list }, guest] = await Promise.all([
      node.docker("GET", `/containers/json?all=1&filters=${encodeURIComponent('{"status":["created","running","restarting"]}')}`),
      usage(node),
    ]);
    const count = (list?.length ?? 0) + node.creating;
    const recent = (list ?? []).filter(({ Created }) => Date.now() / 1000 - Created < 60).length + node.creating;
    return { count, score: guest.busy + recent + 0.1 * (count - recent) + guest.full };
  }

  // Compose creates its containers in a row, and one look is enough for them.
  const usages = new Map();
  function usage(node) {
    const known = usages.get(node);
    if (known && Date.now() - known.at < 5000) return known.value;
    const value = readUsage(node).catch(() => ({ busy: 0, full: 0 }));
    usages.set(node, { at: Date.now(), value });
    return value;
  }

  async function readUsage(node) {
    if (!node.vm) return { busy: 0, full: 0 };
    const { output } = await node.vm.run("head -1 /proc/stat; sleep 0.5; head -1 /proc/stat; cat /proc/loadavg; awk '/^Mem(Total|Available)/ { print $2 }' /proc/meminfo");
    const [before, after, [average], [total], [available]] = output.trim().split("\n")
      .map(line => line.replace(/^cpu\s+/, "").split(/\s+/).map(Number));
    const ticks = after.map((value, i) => value - before[i]);
    const all = ticks.slice(0, 8).reduce((sum, value) => sum + value, 0);
    const busy = all ? 1 - (ticks[3] + ticks[4]) / all : 0;
    // The load average tells how many programs share a busy CPU. It stays high
    // for a minute after the work ends, such as unpacking images.
    return { busy: busy * Math.min(Math.max(average, 1), 4) || 0,
      // Docker's data can be in RAM too, so a VM can run out of it.
      full: available / total < 0.15 ? 4 : 0 };
  }

  // Containers that share a volume, a network namespace or a VM directory must
  // be on the same VM.
  const volumesOf = ({ HostConfig = {} }) => [...new Set([...(HostConfig.Binds ?? []).map(bind => bind.split(":")[0]),
    ...(HostConfig.Mounts ?? []).filter(({ Type }) => Type === "volume").map(({ Source }) => Source)]
    .filter(source => source && !source.startsWith("/")))];
  async function place(config, name) {
    const { HostConfig = {} } = config;
    if (name) { refuseAway("container", name); refuseTaken(name); }
    // Docker on that VM then reports the name conflict.
    const existing = name && await exactly(name);
    if (existing) return existing.node;
    const sources = volumesOf(config);
    for (const source of sources) refuseAway("volume", source);
    const paths = [...(HostConfig.Binds ?? []).map(bind => bind.split(":")[0]),
      ...(HostConfig.Mounts ?? []).filter(({ Type }) => Type === "bind").map(({ Source }) => Source)]
      // The shared host folder and the socket are the same on every VM.
      .filter(source => source?.startsWith("/") && source !== API_SOCKET && !/^\/mnt\/host(\/|$)/.test(source));
    const others = [...(HostConfig.VolumesFrom ?? []).map(from => from.split(":")[0]),
      ...["NetworkMode", "PidMode", "IpcMode"].map(mode => /^container:(.+)/.exec(HostConfig[mode])?.[1]),
      ...(HostConfig.Links ?? []).map(link => link.split(":")[0])].filter(Boolean);
    const required = new Set((await Promise.all(others.map(containerNode))).filter(Boolean));
    const found = (await Promise.all(sources.map(findVolume))).filter(Boolean);
    const can = await Promise.all(found.map(isWaiting)), waiting = found.filter((_, i) => can[i]);
    for (const item of found) if (!waiting.includes(item)) required.add(item.node);
    for (const source of sources) if (volumes.has(source)) required.add(volumes.get(source).node);
    if (paths.length) required.add(manager);
    if (required.size > 1) throw new Error("tinydock: this container shares volumes or namespaces with containers on different VMs");
    let [node] = required;
    if (!node) {
      const list = awake(), loads = await all(load, list);
      const least = Math.min(...loads.map(({ score }) => score));
      // Small differences are noise. Then the number of containers decides.
      [node] = list.filter((_, i) => loads[i].score < least + 0.5)
        .sort((a, b) => loads[list.indexOf(a)].count - loads[list.indexOf(b)].count);
    }
    for (const item of waiting) await placeVolume(item, node);
    return node;
  }

  // The VMs that have an image of this name, the one with the latest first. They differ after a
  // new build, which happens on one VM. Docker notes when an image got a name, but not for copies.
  async function holders(image) {
    const list = awake(), found = await all(node => node.docker("GET", `/images/${image}/json`), list);
    return list.flatMap((node, i) => found[i].status === 200 ? [{ node, id: found[i].json.Id, time: Date.parse(found[i].json.Metadata?.LastTagTime) || 0 }] : [])
      .sort((a, b) => b.time - a.time); // else in the order of the VMs, as builds are on the first
  }

  // For an image that was built, loaded or tagged on one VM
  async function ensureImage(node, image) {
    const path = `/images/${encodeURIComponent(image)}`, [latest, ...others] = await holders(encodeURIComponent(image));
    if (!latest) return; // Docker reports the missing image, and the client pulls it.
    if ([latest, ...others].find(one => one.node === node)?.id === latest.id) return;
    const source = latest.node, key = `${node.number} ${image} ${latest.id}`;
    if (!copies.has(key)) copies.set(key, copyImage(source, node, path).finally(() => copies.delete(key)));
    await copies.get(key);
    log(`copied image ${image} to VM ${node.number}`);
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

  // Docker does not note the time for loaded images. Giving them their name again does.
  function loadImages(req, res) {
    const up = http.request({ host: "127.0.0.1", port: manager.port, method: "POST", path: req.url, headers: req.headers }, from => {
      passHead(res, from);
      let text = "";
      from.on("data", data => { text += data; res.write(data); }).on("error", () => res.destroy()).on("end", async () => {
        for (const [, name] of text.matchAll(/Loaded image: ([^\s"\\]+)/g)) {
          const colon = name.lastIndexOf(":"), query = new URLSearchParams({ repo: name.slice(0, colon), tag: name.slice(colon + 1) });
          await manager.docker("POST", `/images/${name}/tag?${query}`).catch(() => {});
        }
        res.end();
      });
    });
    up.on("error", error => reply(res, 502, { message: `tinydock: VM unreachable: ${error.message}` }));
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }

  // Resolves when it is over. whole: Docker finishes it also when the client leaves.
  function forward(node, req, res, body, seen, { whole = false } = {}) {
    const over = Promise.withResolvers();
    const headers = { ...req.headers };
    if (body) {
      delete headers["transfer-encoding"];
      headers["content-length"] = body.length;
    }
    const up = http.request({ host: "127.0.0.1", port: node.port, method: req.method, path: req.url, headers }, from => {
      passHead(res, from);
      res.flushHeaders();
      if (seen) {
        let text = "";
        from.on("data", data => { text += data; }).on("end", () => { try { seen(JSON.parse(text)); } catch {} });
      }
      from.on("error", () => res.destroy()).pipe(res);
      const readOn = () => { from.unpipe(res); from.resume(); };
      if (whole && res.closed) readOn(); else if (whole) res.on("close", readOn);
    });
    up.on("error", error => reply(res, 502, { message: `tinydock: VM unreachable: ${error.message}` })).on("close", over.resolve);
    res.on("close", () => { if (!res.writableFinished && !whole) up.destroy(); });
    if (body) up.end(body);
    else req.pipe(up);
    return over.promise;
  }

  function reply(res, status, value) {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, json).end(status === 204 ? undefined : JSON.stringify(value));
  }

  // The same request on every VM. Reports the first error, if any.
  async function everywhere(req, res, path, body, combine = ([first]) => first.json) {
    const list = awake(), results = await all(node => node.docker(req.method, path, body), list);
    const failed = results.find(({ status }) => status >= 400);
    const result = failed ?? results[0];
    reply(res, result.status, failed ? failed.json : await combine(results, list));
  }

  // Streams stay open for hours, so a VM that is added later joins them.
  const watchers = new Set();
  function mergeEvents(req, res) {
    res.writeHead(200, json);
    res.flushHeaders();
    const streams = new Set();
    function follow(node) {
      const stream = http.get({ host: "127.0.0.1", port: node.port, path: req.url }, from => {
        let rest = "";
        from.setEncoding("utf8").on("data", data => {
          const lines = (rest + data).split("\n");
          rest = lines.pop();
          for (const line of lines) if (line.trim()) res.write(line + "\n");
        }).on("error", () => {}).on("close", ended);
      }).on("error", ended);
      function ended() {
        if (streams.delete(stream) && !streams.size) res.end();
      }
      streams.add(stream);
    }
    awake().forEach(follow);
    watchers.add(follow);
    res.on("close", () => {
      watchers.delete(follow);
      for (const stream of streams) stream.destroy();
    });
  }

  // Layers are downloaded once and unpacked in every VM.
  async function pull(req, res, query) {
    req.resume();
    // The dashboard shows pulls from other clients, and follows its own already.
    if (!req.headers["x-tinydock-dashboard"]) watchPull(server, res, query);
    const answer = pullAnswer(res);
    const cancel = new AbortController(), { signal } = cancel;
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    const emit = (event, options) => { if (!signal.aborted) answer.emit(event, options); };
    const platform = query.get("platform");
    try {
      if (platform && platform !== "linux/amd64") throw new Error(`the platform is ${platform}`);
      const downloaded = Promise.withResolvers();
      const load = (node, options) => fastPull({ fromImage: query.get("fromImage"), tag: query.get("tag"),
        auth: decodeRegistryAuth(req.headers["x-registry-auth"]), vm: node.vm, docker: node.docker, cacheDir, signal, ...options });
      const first = load(manager, { emit, onImport: downloaded.resolve });
      // Every VM unpacks on its own CPU core, so they can do it at the same time.
      const others = Promise.race([downloaded.promise, first]).then(() =>
        Promise.all(awake().slice(1).map(node => load(node, { emit() {} }))));
      await Promise.all([first, others]);
    } catch (error) {
      if (signal.aborted) return;
      emit({ status: `tinydock: host pull failed (${error.message}), pulling inside the VMs` }, { open: false });
      try {
        await all(node => pullInside(node, req, signal, node === manager ? line => { answer.open(); answer.line(line); } : () => {}));
      } catch ({ message, status }) {
        if (!signal.aborted) answer.fail(message, status);
        return;
      }
    }
    answer.open();
    res.end();
  }

  function pullInside(node, req, signal, line) {
    return new Promise((resolve, reject) => {
      const headers = { ...req.headers };
      delete headers["transfer-encoding"];
      http.request({ host: "127.0.0.1", port: node.port, method: "POST", path: req.url, signal, headers: { ...headers, "content-length": 0 } }, res => {
        let rest = "", failure;
        const read = text => {
          if (!text.trim()) return;
          let event;
          try { event = JSON.parse(text); } catch { return; }
          if (event.error || res.statusCode >= 400) failure = event.error ?? event.message;
          else line(text.trim());
        };
        res.setEncoding("utf8").on("data", data => {
          const lines = (rest + data).split("\n");
          rest = lines.pop();
          lines.forEach(read);
        }).on("error", reject).on("end", () => {
          read(rest);
          if (failure) reject(Object.assign(new Error(failure), { status: res.statusCode >= 400 ? res.statusCode : undefined }));
          else resolve();
        });
      }).on("error", reject).end();
    });
  }

  // Overlay networks belong to the swarm, and only its manager can change them.
  function overlay(body) {
    const { Options, Scope, ...rest } = body;
    if (!["", "bridge", undefined].includes(body.Driver)) return body;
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
      const refused = mapMounts?.(config);
      if (refused) return reply(res, 400, { message: refused });
      useApiSocket(config);
      allowSlowStart(config);
      await choosePorts?.(config, async image => (await Promise.all(awake().map(node => exposedPorts(node.docker, image)))).find(ports => ports.length) ?? []);
      const name = url.searchParams.get("name")?.replace(/^\//, "");
      let release;
      const node = await inTurn(async () => {
        if (res.closed) return;
        const chosen = await place(config, name);
        chosen.creating++;
        release = reserve(chosen, name, volumesOf(config));
        return chosen;
      });
      if (!node) return; // the client has left
      try {
        change?.(config); // after the choice: a path of a VM would mean VM 1
        await ensureImage(node, config.Image);
        if (res.closed) return;
        log(`${url.searchParams.get("name") ?? config.Image} -> VM ${node.number}`);
        return await forward(node, req, res, Buffer.from(JSON.stringify(config)), undefined, { whole: true });
      } finally { release(); node.creating--; }
    }
    if (target === "GET /containers/json") {
      const wanted = Number(url.searchParams.get("limit")), limit = wanted > 0 ? wanted : Infinity; // -1 also means all
      return everywhere(req, res, req.url, undefined, (results, list) =>
        results.flatMap(({ json: found }, i) => found.map(container => ({ ...container, VM: list[i].number }))).sort((a, b) => b.Created - a.Created).slice(0, limit));
    }
    if (target === "POST /commit") return forward(await containerNode(url.searchParams.get("container") ?? "") ?? manager, req, res);
    if (kind === "containers" && action) {
      const wanted = method === "POST" && action === "rename" && url.searchParams.get("name")?.replace(/^\//, "");
      if (wanted) {
        const { node, release } = await inTurn(async () => {
          refuseAway("container", wanted);
          refuseTaken(wanted);
          const { node } = await exactly(wanted) ?? {}, one = await findContainer(id), own = byId(req, one);
          if (node && node !== own) throw Object.assign(new Error(`Conflict. The container name "/${wanted}" is already in use on VM ${node.number}`), { status: 409 });
          return { node: own, release: reserve(own, wanted) };
        });
        req.resume();
        try { return res.closed ? undefined : await forward(node, req, res, Buffer.alloc(0), undefined, { whole: true }); } finally { release(); }
      }
      const one = await findContainer(id), node = method === "POST" ? byId(req, one) : one?.node ?? manager;
      if (method === "POST" && action === "start") {
        // Docker in one VM cannot see the ports of the others.
        const message = await node.forwards?.portProblem(id).catch(() => null);
        if (message) {
          await removeRefused(node.docker, id).catch(() => {});
          return reply(res, 500, { message });
        }
      }
      if (action !== "exec" || method !== "POST") return forward(node, req, res);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      await polling.before(id, body);
      return forward(node, req, res, body, ({ Id }) => { execs.set(Id, node); polling.created(id, body, Id); });
    }
    if (kind === "containers" && method === "DELETE") return forward(byId(req, await findContainer(id)), req, res);
    if (kind === "exec") return forward(execs.get(id) ?? manager, req, res, undefined, method === "GET" ? state => polling.inspected(id, state) : undefined);
    if (kind === "events") return mergeEvents(req, res);
    if (target === "POST /images/create" && url.searchParams.get("fromImage")) return pull(req, res, url.searchParams);
    if (target === "POST /images/load") return loadImages(req, res);
    if (target === "GET /images/json") {
      return everywhere(req, res, req.url, undefined, async results => {
        const images = new Map(), owners = new Map(); // owners: tag -> IDs that have it on some VM
        for (const { Id, RepoTags } of results.flatMap(({ json: list }) => list)) for (const tag of RepoTags ?? []) owners.set(tag, (owners.get(tag) ?? new Set()).add(Id));
        // An older one with the same name, on another VM, has lost it, as for docker inspect.
        const latest = new Map(await Promise.all([...owners].filter(([tag, ids]) => ids.size > 1 && tag !== "<none>:<none>")
          .map(async ([tag]) => [tag, (await holders(encodeURIComponent(tag)))[0]?.id])));
        for (const image of results.flatMap(({ json: list }) => list)) {
          // The same one can have other names on another VM.
          const known = images.get(image.Id) ?? { RepoTags: [], RepoDigests: [] };
          images.set(image.Id, { ...image, ...known, RepoTags: [...new Set([...known.RepoTags, ...(image.RepoTags ?? []).filter(tag => (latest.get(tag) ?? image.Id) === image.Id)])],
            RepoDigests: [...new Set([...known.RepoDigests, ...image.RepoDigests ?? []])] });
        }
        return [...images.values()];
      });
    }
    // An image that only one VM has can still be inspected, tagged or removed.
    if (kind === "images" && id && !["load", "prune", "search", "get"].includes(id)) {
      const image = path.slice("/images/".length).replace(/\/(json|history|push|tag|get)$/, "");
      const [latest, ...others] = await holders(image);
      if (method === "DELETE") for (const { node } of others) await node.docker("DELETE", req.url);
      if (method === "POST" && path.endsWith("/tag")) for (const { node, id } of others) if (id === latest.id) await node.docker("POST", req.url);
      return forward(latest?.node ?? manager, req, res);
    }
    if (target === "POST /networks/create") {
      return forward(manager, req, res, Buffer.from(JSON.stringify(overlay(await body()))));
    }
    if (kind === "networks" && method === "DELETE") {
      req.resume();
      // The swarm hears a moment later that the last container is gone.
      const filters = encodeURIComponent(JSON.stringify({ network: [id] }));
      for (const end = Date.now() + 15000; ;) {
        const { status, json: result } = await manager.docker(method, req.url);
        const wait = /is in use by task/.test(result?.message) && Date.now() < end
          && (await all(node => node.docker("GET", `/containers/json?filters=${filters}`))).every(({ json: list }) => !list?.length);
        if (!wait) return reply(res, status, result);
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    if (kind === "networks" && ["connect", "disconnect"].includes(action)) {
      const config = await body();
      return forward(await containerNode(config.Container) ?? manager, req, res, Buffer.from(JSON.stringify(config)));
    }
    if (target === "POST /volumes/create") {
      const config = await body();
      for (;;) {
        const soon = await inTurn(async () => {
          if (config.Name) refuseAway("volume", config.Name);
          // A container that is being created makes it, too. Others need the turn until then.
          if (volumes.has(config.Name)) return { done: volumes.get(config.Name).done };
          const existing = config.Name && await findVolume(config.Name);
          if (existing) return reply(res, 201, visible(existing.volume));
          // Those of other drivers stay on the first VM: nobody could tell later whether they hold data.
          const local = ["", "local", undefined].includes(config.Driver);
          const created = await manager.docker(method, "/volumes/create", local ? { ...config, Labels: { ...config.Labels, [unplaced]: "1" } } : config);
          reply(res, created.status, visible(created.json));
        });
        if (!soon) return;
        await soon.done;
      }
    }
    if (target === "GET /volumes") {
      return everywhere(req, res, req.url, undefined, results => ({ Warnings: null,
        Volumes: results.flatMap(({ json: { Volumes } }) => Volumes ?? []).map(visible) }));
    }
    if (kind === "volumes" && id !== "prune" && method === "GET") {
      const found = await findVolume(id);
      return found ? reply(res, 200, visible(found.volume)) : forward(manager, req, res);
    }
    if (kind === "volumes" && method === "DELETE") return forward((await findVolume(id))?.node ?? manager, req, res);
    if (target === "GET /info") {
      const sum = (results, key) => results.reduce((total, { json: info }) => total + (info[key] ?? 0), 0);
      return everywhere(req, res, req.url, undefined, results => ({ ...results[0].json, ...Object.fromEntries(
        ["Containers", "ContainersRunning", "ContainersPaused", "ContainersStopped", "NCPU", "MemTotal"].map(key => [key, sum(results, key)])) }));
    }
    // Each VM has its own copy of an image, and both take room.
    if (target === "GET /system/df") {
      const sum = (one, other) => one == null ? other : other == null ? one : Array.isArray(one) ? [...one, ...other] : typeof one === "number" ? one + other
        : typeof one === "object" ? Object.fromEntries([...new Set([...Object.keys(one), ...Object.keys(other)])].map(key => [key, sum(one[key], other[key])])) : one;
      return everywhere(req, res, req.url, undefined, results => {
        const total = results.map(({ json: part }) => part).reduce(sum);
        if (total.Volumes) total.Volumes = total.Volumes.map(visible);
        return total;
      });
    }
    if (id === "prune" && kind !== "networks") {
      return everywhere(req, res, req.url, undefined, results => results.reduce((total, { json: part }) => {
        for (const [key, value] of Object.entries(part)) {
          if (value === null) total[key] ??= null; // nothing on this VM
          else if (Array.isArray(value)) total[key] = [...(total[key] ?? []), ...value];
          else total[key] = typeof value === "number" ? (total[key] ?? 0) + value : value;
        }
        return total;
      }, {}));
    }
    return forward(manager, req, res);
  }

  const server = dockerServer(async (req, res) => {
    await gate?.enter(req, res);
    if (manager.vm?.paused) {
      req.resume();
      res.setHeader("Connection", "close");
      return reply(res, 503, { message: awake().length ? "tinydock: VM 1 is paused, and this address leads there. Ask another one: tinydock exec --vm NAME/2 docker ps. Continue with tinydock resume" : "tinydock: the VMs are paused. Continue with tinydock resume" });
    }
    handle(req, res).catch(error => reply(res, error.status ?? 500, { message: error.message }));
  });

  // attach, exec start and build sessions switch to a raw stream.
  server.on("upgrade", async (req, socket, head) => {
    const close = () => { up?.destroy(); socket.destroy(); };
    let up;
    socket.on("error", close);
    try {
      await gate?.enter(req);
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
    } catch (error) {
      if (up || socket.destroyed) return close();
      const text = JSON.stringify({ message: error.message });
      socket.end(`HTTP/1.1 ${error.status ?? 500} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
    }
  });
  guard(server, host);

  server.addNode = node => {
    prepare(node);
    away.delete(node.number);
    every = [...every, node].sort((a, b) => a.number - b.number);
    for (const follow of watchers) follow(node);
  };

  // pause() stops these nodes. What they have is known before, and nothing new goes there in between.
  server.pausing = (nodes, pause) => inTurn(async () => {
    await Promise.all(nodes.map(async node => { node.names = await namesOn(node).catch(() => undefined); }));
    await pause();
  });

  // No new container goes there afterwards. With keep, the VM's data stays on
  // its disk.
  server.removeNode = (node, { keep }) => inTurn(async () => {
    for (let i = 0; node.creating && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 100));
    if (keep) away.set(node.number, await namesOn(node).catch(() => node.names));
    every = every.filter(other => other !== node);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
