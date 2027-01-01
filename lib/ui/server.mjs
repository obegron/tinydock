// tinydock ui: one page for all VMs and snapshots of this user. It runs no VM
// itself. What it starts goes on after the page and this server have ended.
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostPortProblem } from "../autoforward.mjs";
import { mebibytes } from "../cli.mjs";
import { launch } from "../detach.mjs";
import { forgetMachine, machines, moreArgs } from "../machines.mjs";
import { checkName, request, running } from "../registry.mjs";
import { networkRules } from "../relay.mjs";
import { list as snapshotList } from "../snapshot/list.mjs";

const files = {
  "/": ["index.html", "text/html; charset=utf-8"], "/ui.js": ["ui.js", "text/javascript"],
  "/ui.css": ["ui.css", "text/css"], "/icon.svg": ["../web/icon.svg", "image/svg+xml"], "/style.css": ["../web/style.css", "text/css"],
};
const KINDS = { docker: "docker", linux: "linux", cluster: "cluster", k3s: "kubernetes" };
export const diskFolder = () => path.join(os.homedir(), ".tinydock", "disks");
// Shows that this server knows the key, without telling it.
export const proof = (token, question) => createHmac("sha256", token).update("tinydock ui " + question).digest("hex");
class Refused extends Error {}
const check = (ok, message) => { if (!ok) throw new Refused(message); };

// The command line for what the form of the page says. Each value is part of
// its option, so that none can become an option of its own.
export function startArgs({ kind, name, mem, disk, share, network, ipv6Peers, nodes, jit, bind, port, kernelArgs }) {
  check(Object.hasOwn(KINDS, kind), "unknown kind of machine");
  checkName(name);
  const many = kind === "cluster" || kind === "k3s", args = many ? ["cluster"] : [];
  if (kind === "k3s") args.push("--type=k3s");
  if (kind === "linux") args.push("--no-docker");
  args.push(`--name=${name}`);
  const text = (option, value) => {
    if (value === undefined || value === null || value === "") return;
    check(typeof value === "string" && value.length < 4096 && !/[\0\n]/.test(value), `${option} is not valid`);
    args.push(`--${option}=${value}`);
  };
  if (mem) { const size = mebibytes(String(mem)); check(size >= 64 && size <= 8192, "memory must be from 64m to 8g, such as 2g"); args.push(`--mem=${mebibytes(String(mem))}`); }
  for (const [option, value] of [["disk", disk], ["share", share]]) check(!value || path.isAbsolute(value), `the ${option} needs a full path, such as ${path.join(os.homedir(), option)}`);
  text("disk", disk); text("share", share);
  if (network) try { networkRules(network); } catch (error) { throw new Refused(`network: ${error.message}`); }
  text("network", network); text("bind", bind);
  if (!many) text("kernel-args", kernelArgs);
  if (many) text("ipv6-peers", ipv6Peers);
  if (many && nodes) { check(Number.isInteger(nodes) && nodes >= 1 && nodes <= 8, "a cluster has 1 to 8 VMs"); args.push(`--nodes=${nodes}`); }
  if (jit === false) args.push("--no-jit");
  if (port && kind !== "linux") args.push(`--port=${port}`);
  return args;
}

// The same machine as before, from the note of lib/machines.mjs
const kindOf = ({ type, docker }) => type === "vm" ? docker ? "docker" : "linux" : type === "k3s" ? "k3s" : "cluster";
export const againArgs = ({ mem, disk, share, network, ipv6Peers, nodes, jit, bind, kernelArgs, more, ...machine }, { name, port }) =>
  [...startArgs({ kind: kindOf(machine), name, mem, disk, share, network, ipv6Peers, nodes, jit, bind: bind === "127.0.0.1" ? undefined : bind, port, kernelArgs }), ...moreArgs({ mock: machine.mock, ...more })];

async function publishedPorts(entry) {
  if (!entry.dockerHost || entry.vms.every(({ state }) => state !== "ready")) return {};
  const address = new URL(entry.dockerHost), host = address.hostname === "0.0.0.0" ? "127.0.0.1" : address.hostname;
  try {
    const response = await fetch(`http://${host}:${address.port}/containers/json`, { signal: AbortSignal.timeout(1500) });
    const containers = await response.json(), ports = new Map();
    for (const { Names, Ports } of containers) for (const { PublicPort, PrivatePort, Type } of Ports ?? []) {
      if (PublicPort && Type === "tcp") ports.set(PublicPort, { port: PublicPort, container: Names?.[0]?.slice(1), href: `${[443, 8443].includes(PrivatePort) ? "https" : "http"}://${host}:${PublicPort}/` });
    }
    return { containers: containers.length, ports: [...ports.values()].sort((a, b) => a.port - b.port).slice(0, 30) };
  } catch { return {}; }
}

export async function startUI({ port = 0, token = randomBytes(24).toString("hex"), start = launch, snapshots = snapshotList }) {
  const jobs = new Map(), stopping = new Set(), reserved = new Set();
  let next = 1, saved = { at: 0, list: [] }, host;

  async function savedOnes(fresh) {
    // Their sizes take a while to add up.
    if (fresh || Date.now() - saved.at > 15000) saved = { at: Date.now(), list: await snapshots().catch(() => []) };
    return saved.list;
  }
  async function freePort(wanted) {
    for (const candidate of new Set([wanted, ...Array.from({ length: 100 }, (_, i) => 2375 + i)])) {
      if (!candidate || reserved.has(candidate) || await hostPortProblem(candidate, "tcp", "127.0.0.1")) continue;
      reserved.add(candidate);
      return candidate;
    }
    throw new Refused("no port is free for the Docker API");
  }
  async function freeName(base, taken) {
    base = base.replace(/[^a-z0-9_.-]+/gi, "-").replace(/^[^a-z0-9]+/i, "").slice(0, 30) || "vm";
    for (let i = 1; ; i++) { const name = i === 1 ? base : `${base}-${i}`; if (!taken.has(name)) return name; }
  }
  const takenNames = async () => new Set([...(await running()).map(({ name }) => name), ...machines().map(({ name }) => name), ...[...jobs.values()].filter(job => !job.error).map(({ name }) => name)]);

  function run(job, attempts) {
    const id = next++;
    Object.assign(job, { id, since: Date.now(), message: "Starting" });
    jobs.set(id, job);
    (async () => {
      let result;
      for (const args of attempts) {
        const said = [];
        job.current = start(args, job.name, { cwd: os.homedir(), persistent: true, env: { TINYDOCK_BY: "ui" },
          onSay: text => { said.push(text); job.message = text; } });
        result = await job.current;
        job.log = result.log;
        // Another copy has the same ports: try the next address.
        if (!result.code || job.cancelled || !/Use --bind/.test(said.at(-1))) break;
      }
      reserved.delete(job.port);
      if (!result.code || job.cancelled) jobs.delete(id); else job.error = job.message;
    })().catch(error => { reserved.delete(job.port); job.error = error.message; });
    return { id, name: job.name };
  }

  async function entryOf({ name, pid }) {
    const entry = (await running()).find(entry => entry.name === name && entry.pid === pid);
    check(entry, `${name} is not running any more`);
    return entry;
  }
  const act = action => async body => request(await entryOf(body), "/" + action, { method: "POST" });

  const actions = {
    async create(body) {
      const { kind, keep } = body, taken = await takenNames();
      check(Object.hasOwn(KINDS, kind), "unknown kind of machine");
      if (body.name) { checkName(body.name); check(!taken.has(body.name), `there is already a machine with the name ${body.name}`); }
      const name = body.name || await freeName(KINDS[kind], taken), many = kind === "cluster" || kind === "k3s";
      const options = { ...body, name, bind: undefined, port: undefined, disk: keep ? body.disk || path.join(diskFolder(), many ? name : name + ".img") : undefined };
      startArgs(options); // before a port is taken
      const port = kind === "linux" ? undefined : await freePort();
      if (options.disk === path.join(diskFolder(), path.basename(options.disk ?? ""))) await import("node:fs").then(fs => fs.mkdirSync(diskFolder(), { recursive: true, mode: 0o700 }));
      return run({ name, kind, port, disk: options.disk }, [startArgs({ ...options, port })]);
    },
    // One that kept its data on a disk
    async start({ disk }) {
      const machine = machines().find(machine => machine.disk === disk);
      check(machine, "this machine is not in the list any more");
      check(!(await running()).some(entry => entry.disk === disk) && ![...jobs.values()].some(job => job.disk === disk && !job.error), `${machine.name} is already running`);
      for (const [id, job] of jobs) if (job.disk === disk) jobs.delete(id);
      const kind = kindOf(machine);
      const others = new Set((await running()).map(({ name }) => name)), name = others.has(machine.name) ? await freeName(machine.name, await takenNames()) : machine.name;
      const port = kind === "linux" ? undefined : await freePort(machine.port);
      return run({ name, kind, port, disk }, [againArgs(machine, { name, port })]);
    },
    async copy({ dir }) {
      const snapshot = (await savedOnes()).find(item => item.dir === dir); // only what the list shows, not any folder
      check(snapshot, "this snapshot is not in the list any more");
      check(snapshot.docker, "only snapshots with Docker can run here. For this one: tinydock snapshot restore DIR --exec COMMAND");
      check(snapshot.works !== false, `this snapshot needs ${snapshot.needs?.join(", ")}`);
      const name = await freeName((snapshot.name ?? snapshot.title ?? path.basename(dir)).replace(/^@/, ""), await takenNames());
      const addresses = process.platform === "darwin" ? ["127.0.0.1"] : Array.from({ length: 9 }, (_, i) => `127.0.0.${i + 1}`);
      return run({ name, kind: "copy", snapshot: dir }, addresses.map(bind => ["snapshot", "restore", dir, `--name=${name}`, `--bind=${bind}`]));
    },
    async stop(body) {
      const entry = await entryOf(body), key = `${entry.name} ${entry.pid}`;
      for (const job of jobs.values()) if (job.name === entry.name) job.cancelled = true;
      await request(entry, "/stop", { method: "POST" });
      stopping.add(key);
    },
    pause: act("pause"), resume: act("resume"), checkpoint: act("checkpoint"), reset: act("reset"), open: act("web"),
    // Gives up a start, or takes a failed one off the list.
    dismiss({ id }) {
      const job = jobs.get(id);
      if (!job) return;
      if (job.error) jobs.delete(id); else { job.cancelled = true; job.message = "Stopping"; job.current?.cancel(); }
    },
    forget({ disk }) { forgetMachine(disk); },
    async log({ id }) {
      const job = jobs.get(id);
      check(job?.log, "there are no messages");
      return { text: (await readFile(job.log, "utf8")).slice(-20000) };
    },
  };

  async function state(fresh) {
    const [entries, saves] = await Promise.all([running(), savedOnes(fresh)]);
    const known = new Set(entries.map(({ name, pid }) => `${name} ${pid}`));
    for (const key of stopping) if (!known.has(key)) stopping.delete(key);
    const pending = [...jobs.values()];
    const live = await Promise.all(entries.map(async ({ socket, ...entry }) => ({ ...entry, stopping: stopping.has(`${entry.name} ${entry.pid}`), ...await publishedPorts(entry),
      message: entry.vms.length && entry.vms[0].state !== "starting" ? undefined : pending.find(job => job.name === entry.name && !job.error)?.message })));
    const disks = new Set([...entries.map(({ disk }) => disk), ...pending.map(({ disk }) => disk)].filter(Boolean));
    return {
      running: live, stopped: machines().filter(({ disk }) => !disks.has(disk)), snapshots: saves, home: os.homedir(), disks: diskFolder(), separator: path.sep,
      // Until it is in the list of those that run, and those that failed
      starting: pending.filter(job => job.error || !entries.some(({ name }) => name === job.name)).map(({ id, name, kind, since, message, error, log, disk }) => ({ id, name, kind, since, message, error, disk, log: !!log })),
      memory: { free: process.availableMemory?.() ?? os.freemem(), total: os.totalmem() },
    };
  }

  const secret = Buffer.from(token);
  const allowed = ({ headers }) => {
    const given = Buffer.from(/^Bearer (\S+)$/.exec(headers.authorization ?? "")?.[1] ?? "");
    return (headers.origin === undefined || headers.origin === `http://${host}`) && given.length === secret.length && timingSafeEqual(given, secret);
  };
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
    // Any other name for this address is a page that somebody else made.
    if (req.headers.host !== host) return res.writeHead(403).end();
    try {
      const { pathname, searchParams } = new URL(req.url, "http://x");
      if (req.method === "GET" && Object.hasOwn(files, pathname)) {
        const [file, type] = files[pathname];
        return res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'" }).end(await readFile(new URL(file, import.meta.url)));
      }
      const action = /^\/api\/(\w+)$/.exec(pathname)?.[1];
      if (!action) return reply(404, { message: "not found" });
      if (action === "hello" && req.method === "GET") return reply(200, { proof: proof(token, searchParams.get("q") ?? "") });
      if (!allowed(req)) return reply(401, { message: "this page needs the address that tinydock ui printed" });
      if (action === "state" && req.method === "GET") return reply(200, await state(searchParams.has("fresh")));
      if (req.method !== "POST" || !Object.hasOwn(actions, action)) return reply(404, { message: "not found" });
      let text = "";
      for await (const chunk of req.setEncoding("utf8")) { text += chunk; if (text.length > 65536) return reply(413, { message: "too long" }); }
      reply(200, await actions[action](JSON.parse(text || "{}")) ?? {});
    } catch (error) { reply(409, { message: error.message }); }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${server.address().port}`;
  return { url: `http://${host}/#${token}`, close: () => { server.close(); server.closeAllConnections(); } };
}
