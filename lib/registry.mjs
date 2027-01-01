// The VMs of this user that run now, for tinydock list, exec and inspect. Each
// tinydock listens on a socket that only this user can open, and leaves a
// file with its name and address in ~/.tinydock/vms. Where a sandbox forbids such
// sockets, it is a port of this computer, for those who know the key in that file.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { pcapHeader, pcapRecord } from "./capture.mjs";
import { detached } from "./detach.mjs";

export const vmsDir = () => path.join(os.homedir(), ".tinydock", "vms");
// What a system says that does not let a program have such a socket
export const noSockets = error => ["EPERM", "EACCES", "EAFNOSUPPORT", "EPROTONOSUPPORT", "EOPNOTSUPP", "ENOTSUP", "ENOSYS"].includes(error.code);
const KEY = "x-tinydock-key";
export const ALL_IN_ONE = 'tinydock -- sh -c "tinydock exec ..."';

const NAME = /^[a-z0-9][a-z0-9_.-]{0,40}$/i;
export function checkName(name) {
  if (!NAME.test(name)) throw new Error("--name takes letters, digits, dots, dashes and underscores, up to 41");
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Takes the name, or the first free one after base: tinydock, tinydock-2, ...
function claim(dir, base, name, entry) {
  for (let i = 1; ; i++) {
    const own = name ?? (i === 1 ? base : `${base}-${i}`), file = path.join(dir, own + ".json");
    const data = JSON.stringify({ ...entry, name: own });
    for (let again = true; ; again = false) {
      try {
        fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
        return { name: own, file };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      if (!again || !dropStale(file)) break;
    }
    if (name) throw new Error(`a VM with the name ${name} is already running. See tinydock list`);
  }
}

// Those that ended without a word
const vanished = new Set();
const whyGone = name => vanished.has(name) ? `. ${name} ended without tinydock stop. If programs end here with the command that started them, do everything in one: ${ALL_IN_ONE}` : "";
// gone: nobody listens there any more. After a crash, another program can have its number.
function dropStale(file, gone = false) {
  let entry;
  try { entry = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return true; }
  // An entry without a pid is being written now.
  if (!entry || (!gone && alive(entry.pid))) return false;
  vanished.add(entry.name);
  fs.rmSync(file, { force: true });
  if (process.platform !== "win32" && typeof entry.socket === "string") fs.rmSync(entry.socket, { force: true });
  return true;
}

// Who started this one. The page and the dashboards say so themselves.
const starter = process.env.TINYDOCK_BY;
delete process.env.TINYDOCK_BY;
const startedBy = () => starter ?? (detached ? "detach" : /tinydock(\.mjs)?$/.test(process.argv[1] ?? "") ? "terminal" : "program");

// info() describes the VMs: { vms: [{ state, ... }], ... }. session(n, options) opens a
// connection to VM n, see openSession. capture(n, onPacket, options) is watchPackets() of
// class VM. links: for tinydock link. actions: more requests, by name.
export async function register({ base = "tinydock", name, info, session, capture, links, actions = {}, dir = vmsDir() }) {
  if (name !== undefined) checkName(name);
  const by = startedBy();
  let checkpoint; // when the last one was made
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let socket = path.join(dir, randomUUID().slice(0, 8) + ".sock"), folder;
  if (process.platform === "win32") socket = `\\\\.\\pipe\\tinydock-${randomUUID()}`;
  // The system's limit for the path of a socket
  else if (Buffer.byteLength(socket) > 100) socket = path.join(folder = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-")), "s");
  let own, file, key;
  const knows = ({ headers }) => {
    if (!key) return true;
    const given = Buffer.from(headers[KEY] ?? ""), wanted = Buffer.from(key);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  };
  if (links) {
    actions = { ...actions, link: options => links.set(options), hold: options => links.hold(options) };
  }

  const server = http.createServer(async (req, res) => {
    if (!knows(req)) return res.writeHead(403).end();
    const reply = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    try {
      const { pathname, searchParams } = new URL(req.url, "http://x"), action = pathname.slice(1);
      if (action === "info") return reply(200, { by, checkpoint, ...info(), ...(links && { link: links.state() }), uses: process.memoryUsage.rss(), name: own, pid: process.pid });
      if (req.method === "POST" && Object.hasOwn(actions, action)) {
        const answer = await actions[action](Object.fromEntries(searchParams)) ?? {};
        if (action === "checkpoint") { checkpoint = Date.now(); links?.made(searchParams.get("name") ?? "", searchParams.get("group")); }
        if (action === "checkpoints" && searchParams.has("drop")) links?.forget(searchParams.get("drop"));
        if (action === "reset") links?.returned(searchParams.get("name") ?? "");
        if (action === "checkpoints" && !answer.checkpoints.length) checkpoint = undefined;
        return reply(200, answer);
      }
      reply(404, { message: `tinydock ${action} works with a single VM, not with a cluster` });
    } catch (error) { reply(409, { message: error.message }); }
  });
  server.on("upgrade", async (req, client, head) => {
    client.on("error", () => {});
    if (!knows(req)) return client.destroy();
    const switched = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tinydock\r\n\r\n";
    try {
      const { pathname, searchParams } = new URL(req.url, "http://x"), number = Number(searchParams.get("vm") ?? 1);
      if (pathname === "/capture") {
        if (!capture) throw new Error("this one has no packets to show");
        // The head comes first, and says that it has begun.
        client.write(Buffer.concat([Buffer.from(switched), pcapHeader()]));
        // A reader that does not keep up loses the connection, not packets unnoticed.
        const end = capture(number, packet => {
          if (client.writableLength > 256 * 2 ** 20) client.destroy(); else client.write(pcapRecord(packet));
        }, { all: searchParams.get("all") === "1" });
        client.on("close", end).on("end", () => client.end()).resume();
        return;
      }
      if (pathname === "/link") {
        if (!links) throw new Error(`${own} is a cluster. Links are between single VMs`);
        const begin = links.accept(client, Object.fromEntries(searchParams));
        client.write(switched);
        if (head.length) client.unshift(head);
        begin();
        return;
      }
      const guest = await session(number, { console: searchParams.get("console") !== "0" });
      client.on("close", () => guest.destroy());
      guest.on("error", () => {}).on("close", () => client.end());
      client.write(switched);
      if (head.length) guest.write(head);
      guest.pipe(client);
      client.pipe(guest);
    } catch (error) {
      const body = JSON.stringify({ message: error.message });
      client.end(`HTTP/1.1 409 Conflict\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
  });
  function close() {
    links?.close();
    server.close();
    server.closeAllConnections();
    if (file) fs.rmSync(file, { force: true });
    if (process.platform !== "win32" && !key) fs.rmSync(socket, { force: true });
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  }
  try {
    const listen = (...where) => new Promise((resolve, reject) => server.once("error", reject).listen(...where, () => { server.off("error", reject); resolve(); }));
    try {
      await listen(socket);
      if (process.platform !== "win32") fs.chmodSync(socket, 0o600);
    } catch (error) {
      if (!noSockets(error)) throw error;
      server.removeAllListeners("error");
      key = randomBytes(24).toString("hex");
      await listen(0, "127.0.0.1");
      socket = { port: server.address().port, key };
    }
    if (name !== undefined) {
      const file = path.join(dir, name + ".json");
      let entry;
      try { entry = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      if (entry) await request(entry, "/info").catch(({ gone }) => dropStale(file, gone));
    }
    ({ name: own, file } = claim(dir, base, name, { pid: process.pid, socket }));
    if (links) links.name = own;
  } catch (error) { close(); throw error; }
  server.unref();
  return { name: own, close, sandbox: !!key };
}

export function request(entry, route, { method = "GET", upgrade } = {}) {
  return new Promise((resolve, reject) => {
    const { port, key } = entry.socket;
    const headers = { ...(upgrade && { Connection: "Upgrade", Upgrade: "tinydock" }), ...(key && { [KEY]: key }) };
    const req = http.request({ ...(key ? { host: "127.0.0.1", port } : { socketPath: entry.socket }), path: route, method, headers, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", data => { text += data; }).on("error", reject).on("end", () => {
        let answer;
        try { answer = JSON.parse(text); } catch {}
        if (res.statusCode === 200) resolve(answer); else reject(new Error(answer?.message ?? `unexpected answer ${res.statusCode}`));
      });
    });
    req.on("error", error => reject(["ECONNRESET", "ECONNREFUSED", "ENOENT"].includes(error.code) ? Object.assign(new Error(`${entry.name ?? "the VM"} has stopped`), { gone: error.code !== "ECONNRESET" }) : error)).on("upgrade", (res, socket, head) => {
      if (head.length) socket.unshift(head);
      resolve(socket);
    }).end();
    if (!upgrade && method === "GET") req.setTimeout(5000, () => req.destroy(new Error("it does not answer")));
  });
}

// Everything that runs now, oldest first.
export async function running(dir = vmsDir()) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(file => file.endsWith(".json")); } catch {}
  const found = await Promise.all(files.map(async name => {
    const file = path.join(dir, name);
    let entry;
    try { entry = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return; }
    try {
      return { ...await request(entry, "/info"), socket: entry.socket };
    } catch (error) {
      if (!dropStale(file, error.gone)) return { ...entry, type: "unknown", vms: [], error: error.message };
    }
  }));
  return found.filter(Boolean).sort((a, b) => (a.started ?? 0) - (b.started ?? 0));
}

const address = text => text?.replace("//localhost:", "//127.0.0.1:").replace(/\/$/, "");

// The one that a command is for: --vm NAME, or NAME/2 for VM 2 of a cluster.
// Without it, the one that DOCKER_HOST names, or the only one.
export function choose(entries, wanted, dockerHost = process.env.DOCKER_HOST) {
  const names = entries.map(entry => entry.name).join(", ");
  if (wanted === undefined && dockerHost && entries.length) {
    wanted = entries.find(entry => address(entry.dockerHost) === address(dockerHost))?.name;
    // Another address on this computer was a VM, perhaps. Other ones are no VM of tinydock.
    if (!wanted && /^tcp:\/\/(127\.|localhost\b)/.test(dockerHost)) throw new Error(`DOCKER_HOST is ${dockerHost}, and no VM that runs has this address. These run: ${names}. Choose one with --vm NAME`);
  }
  const [, name, number] = /^(.*?)(?:\/(\d+))?$/.exec(wanted ?? "");
  if (!entries.length) throw new Error(`no VM is running. Start one with tinydock${whyGone(name || [...vanished].at(-1))}`);
  if (!wanted && entries.length > 1) throw new Error(`several are running: ${names}. Choose one with --vm NAME`);
  const entry = wanted ? entries.find(entry => entry.name === name) : entries[0];
  if (!entry) throw new Error(`no VM with the name ${name} is running. These are: ${names}${whyGone(name)}`);
  const vm = Number(number ?? 1);
  if (entry.vms.length && !entry.vms[vm - 1]) throw new Error(`${entry.name} has no VM ${vm}`);
  return { entry, vm };
}
