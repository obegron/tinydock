// tinydock why: what a process waits for now, and on whom, along the whole chain. The VM only
// reads its own /proc: nothing is stopped or traced. The conclusions are made here.
import { PassThrough } from "node:stream";
import { runSession } from "./exec.mjs";

// x86_64
const CALLS = { 0: "read", 17: "read", 19: "read", 45: "read", 47: "read", 1: "write", 18: "write", 20: "write", 44: "write", 46: "write", 40: "write", 2: "open", 257: "openat", 437: "openat", 7: "poll", 271: "poll", 23: "select", 270: "select",
  232: "epoll", 281: "epoll", 441: "epoll", 35: "nanosleep", 230: "clock_nanosleep", 42: "connect", 43: "accept", 288: "accept", 61: "wait4", 247: "waitid", 72: "fcntl", 73: "flock", 74: "fsync", 75: "fsync", 162: "fsync", 306: "fsync",
  34: "signal", 128: "signal", 130: "signal", 202: "futex" };

export const DUMP = `cd /proc
echo @syscall; grep -H '' [0-9]*/task/*/syscall 2>/dev/null
echo @stat; grep -H '' [0-9]*/task/*/stat 2>/dev/null
echo @ns; grep -H '^NSpid' [0-9]*/task/*/status 2>/dev/null
echo @wchan; grep -H '' [0-9]*/task/*/wchan 2>/dev/null
echo @ps; ps -ww -eo pid=,cgroup:300=,args=
echo @fd; ls -l [0-9]*/fd 2>/dev/null
echo @net; ls -l [0-9]*/ns/net 2>/dev/null
echo @locks; cat locks
echo @frozen; find /sys/fs/cgroup -name cgroup.freeze -exec grep -l 1 {} + 2>/dev/null
echo @uptime; cat uptime; date +%s
echo @containers; [ -S /var/run/docker.sock ] && wget -qO- -Y off -T 10 'http://127.0.0.1:2375/containers/json?all=1'; echo`;

const sections = text => {
  const parts = {};
  let part;
  for (const line of text.split("\n")) if (/^@\w+$/.test(line)) part = parts[line.slice(1)] = []; else part?.push(line);
  return parts;
};
// "12/task/13/stat:..." of grep -H
const perThread = (lines, use) => { for (const line of lines ?? []) { const [, pid, tid, rest] = /^(\d+)\/task\/(\d+)\/\w+:(.*)$/.exec(line) ?? []; if (pid) use(Number(pid), Number(tid), rest); } };

export function readDump(text) {
  const parts = sections(text), processes = new Map();
  let containers = [];
  try { containers = JSON.parse(parts.containers.join("")); } catch {}
  containers = containers.map(({ Id, Names, State, NetworkSettings }) => ({ id: Id, name: Names[0].slice(1), state: State, addresses: Object.values(NetworkSettings?.Networks ?? {}).map(({ IPAddress }) => IPAddress).filter(Boolean) }));
  for (const line of parts.ps) {
    const [, pid, cgroup, command] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    if (pid) processes.set(Number(pid), { pid: Number(pid), cgroup: cgroup.replace(/^.*?::/, ""), command: command.trim(), container: containers.find(({ id }) => cgroup.includes(id))?.name, threads: new Map(), files: [] });
  }
  const thread = (pid, tid) => {
    const process = processes.get(pid);
    if (process && !process.threads.has(tid)) process.threads.set(tid, { tid, args: [] });
    return process?.threads.get(tid) ?? {};
  };
  perThread(parts.stat, (pid, tid, rest) => {
    const fields = rest.slice(rest.lastIndexOf(")") + 2).split(" ");
    Object.assign(thread(pid, tid), { state: fields[0], ticks: Number(fields[11]) + Number(fields[12]) });
    if (pid === tid && processes.has(pid)) processes.get(pid).parent = Number(fields[1]);
  });
  perThread(parts.syscall, (pid, tid, rest) => {
    const [number, ...args] = rest.split(" ");
    Object.assign(thread(pid, tid), number === "running" ? { running: true } : { raw: rest, call: CALLS[number] ?? `system call ${number}`, args: args.slice(0, 6).map(BigInt) });
  });
  perThread(parts.wchan, (pid, tid, rest) => { thread(pid, tid).wchan = rest === "0" ? "" : rest; });
  // Its numbers from outside to inside of a container
  perThread(parts.ns, (pid, tid, rest) => { thread(pid, tid).inside = Number(rest.trim().split(/\s+/).at(-1)); });
  let at;
  for (const line of parts.fd) {
    const folder = /^(\d+)\/fd:$/.exec(line);
    if (folder) { at = processes.get(Number(folder[1])); continue; }
    const [, r, w, fd, target] = /^l([r-])([w-])\S* .* (\d+) -> (.*)$/.exec(line) ?? [];
    if (fd) at?.files.push({ fd: Number(fd), reads: r === "r", writes: w === "w", target });
  }
  for (const line of parts.net) { const [, pid, space] = / (\d+)\/ns\/net -> (.*)$/.exec(line) ?? []; if (pid && processes.has(Number(pid))) processes.get(Number(pid)).network = space; }
  const locks = parts.locks.flatMap(line => {
    const [, id, waits, kind, pid, file] = /^(\d+): (-> )?(\w+)\s+\S+\s+\S+\s+(-?\d+) (\S+)/.exec(line) ?? [];
    return id ? [{ id, waits: Boolean(waits), kind, pid: Number(pid), file }] : [];
  });
  return { processes, containers, locks, frozen: parts.frozen.filter(Boolean).map(file => file.replace(/^\/sys\/fs\/cgroup/, "").replace(/\/cgroup\.freeze$/, "")), uptime: parseFloat(parts.uptime[0]), now: Number(parts.uptime[1]) };
}

export const hexAddress = text => {
  const [ip, port] = text.split(":");
  const words = ip.match(/.{8}/g).map(word => word.match(/../g).reverse().map(byte => parseInt(byte, 16)));
  const v4 = words.length === 1 ? words[0] : words[0].every(n => !n) && words[1].every(n => !n) && words[2].join() === "0,0,255,255" ? words[3] : undefined;
  if (v4) return { ip: v4.join("."), port: parseInt(port, 16) };
  if (words.flat().every(n => !n)) return { ip: "0.0.0.0", port: parseInt(port, 16) };
  const host = words.flat().map(byte => byte.toString(16).padStart(2, "0")).join("").match(/.{4}/g).map(part => part.replace(/^0+(?=.)/, "")).join(":");
  return { ip: host.replace(/(^|:)0(:0)+(:|$)/, "::"), port: parseInt(port, 16) };
};
const same = (a, b) => a.ip === b.ip && a.port === b.port;
const ANY = "0.0.0.0", LISTEN = "0A";

// One line for each: "@net:[1]", then the tables of that network
export function readSockets(text) {
  const spaces = new Map();
  let space;
  for (const line of text.split("\n")) {
    if (line.startsWith("@")) { spaces.set(line.slice(1), space = { tcp: [], unix: new Map(), peers: new Map() }); continue; }
    const f = line.trim().split(/\s+/);
    if (/^\d+:$/.test(f[0]) && f.length > 9) {
      const [sending, unread] = f[4].split(":").map(part => parseInt(part, 16));
      space?.tcp.push({ local: hexAddress(f[1]), remote: hexAddress(f[2]), state: f[3], sending, unread, inode: f[9] });
    } else if (/^[0-9a-f]{8,}:$/i.test(f[0])) space?.unix.set(f[6], f[7]);
    else if (f[0]?.startsWith("u_")) space?.peers.set(f[5], f[7]);
  }
  return spaces;
}
// Asks the VM for one more thing each time. They run in one shell, which stays open.
export class Guest {
  constructor(socket) {
    this.input = new PassThrough();
    this.output = new PassThrough().setEncoding("utf8");
    this.text = "";
    this.output.on("data", data => { this.text += data; this.check?.(); });
    this.done = runSession(socket, { args: ["sh"], input: this.input, output: this.output, errors: new PassThrough().resume(), tty: false }).catch(error => { this.failed = error; this.check?.(); });
  }
  // One after the other
  run(script) { return this.last = (this.last ?? Promise.resolve()).catch(() => {}).then(() => this.ask(script)); }
  ask(script) {
    this.input.write(`{ ${script}\n} 2>/dev/null </dev/null; echo; echo @@end\n`);
    return new Promise((resolve, reject) => {
      this.check = () => {
        const end = this.text.indexOf("\n@@end\n");
        if (end < 0 && this.failed) reject(this.failed);
        if (end < 0) return;
        const text = this.text.slice(0, end);
        this.text = this.text.slice(end + 7);
        this.check = undefined;
        resolve(text);
      };
      this.check();
    });
  }
  async end() { this.input.end(); await this.done; }
}

const quote = text => `'${text.replaceAll("'", `'\\''`)}'`;
const short = (text, length = 70) => text.length > length ? text.slice(0, length - 1) + "…" : text;
const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const MANY = 4;
// These start everything here, so a chain that comes to them has left what is of interest.
const DOCKER = /^(\/usr\/bin\/)?(dockerd|containerd|containerd-shim-runc-v2|docker-proxy)( |$)/;

// run(script) gives what a script prints in the VM. For a cluster: vm is its number, others() gives
// a Why for each of the other VMs, names has the addresses of services and containers, and pods
// the names of Kubernetes' pods by their uid.
export class Why {
  constructor(run, { vm, others = async () => [], names = new Map(), pods = new Map() } = {}) { Object.assign(this, { run, vm, others, names, pods, used: [] }); }

  async load() {
    Object.assign(this, readDump(await this.run(DUMP)));
    for (const process of this.processes.values()) {
      const pod = this.pods.get(/\/pod([0-9a-f]{8}([-_][0-9a-f]{4}){3}[-_][0-9a-f]{12})/.exec(process.cgroup)?.[1].replaceAll("_", "-"));
      if (pod) Object.assign(process, { container: pod, pod: true });
    }
    const one = new Map();
    for (const { pid, network } of this.processes.values()) if (network && !one.has(network)) one.set(network, pid);
    this.sockets = readSockets(await this.run([...one].map(([space, pid]) => `echo '@${space}'; cat /proc/${pid}/net/tcp /proc/${pid}/net/tcp6 /proc/${pid}/net/unix; nsenter -t ${pid} -n ss -xanH`).join("\n")));
    return this;
  }

  // Which processes a name or number means
  find(wanted) {
    if (/^\d+$/.test(wanted) && this.processes.has(Number(wanted))) return [Number(wanted)];
    const inPod = [...this.processes.values()].filter(({ pod, container, command }) => pod && container === wanted && command !== "/pause").map(({ pid }) => pid);
    if (inPod.length) return inPod;
    const container = this.containers.find(({ name, id }) => name === wanted || (wanted.length >= 4 && id.startsWith(wanted)));
    if (!container) throw new Error(/^\d+$/.test(wanted) ? `there is no process ${wanted} in this VM. See tinydock inspect` : `there is no container ${wanted}${this.containers.length ? `. These are: ${this.containers.map(({ name }) => name).join(", ")}` : ""}`);
    const pids = [...this.processes.values()].filter(one => one.container === container.name).map(({ pid }) => pid);
    if (!pids.length) throw new Error(`${container.name} is not running. See docker logs ${container.name}`);
    return pids;
  }

  // For each process that no other one leads to: { pid, command, container, waits: [{ text, on, end }] }
  async explain(wanted) {
    const pids = this.find(wanted), roots = [], shown = new Set();
    // Those that others start come later, as they are often in the chain of the first.
    for (const pid of pids.sort((a, b) => a - b)) {
      if (shown.has(pid)) continue;
      const root = await this.process(pid, []);
      const mark = ({ pid, vm, waits }) => { if (vm === this.vm) shown.add(pid); for (const { on } of waits) on?.forEach(mark); };
      mark(root);
      roots.push(root);
    }
    const all = new Set([this]);
    for (const one of all) for (const other of one.asked ?? []) all.add(other);
    const moved = (await Promise.all([...all].map(one => one.moved()))).flat();
    return { processes: roots, moved };
  }

  // Those that no longer stand where they stood
  async moved() {
    if (!this.used.length) return [];
    const text = await this.run(`grep -H '' ${this.used.map(one => `/proc/${one.pid}/task/${one.thread.tid}/syscall`).join(" ")} /dev/null`);
    const now = new Map(text.split("\n").map(line => /\/task\/(\d+)\/syscall:(.*)$/.exec(line)?.slice(1)).filter(Boolean).map(([tid, raw]) => [Number(tid), raw]));
    return [...new Set(this.used.filter(({ thread }) => now.get(thread.tid) !== thread.raw).map(({ pid }) => pid))];
  }

  async process(pid, path) {
    const process = this.processes.get(pid);
    if (!process) return { pid, command: "", waits: [{ end: "it has just ended" }] };
    const node = { pid, vm: this.vm, command: process.command, container: process.container, waits: [] };
    if (path.some(one => one.pid === pid && one.why === this)) { node.waits.push({ end: this.circle(path, pid), circle: true }); return node; }
    if (this.frozen.some(group => process.cgroup === group || process.cgroup.startsWith(group + "/"))) {
      node.waits.push({ end: process.container && !process.pod ? `it is paused: docker unpause ${process.container}` : "its cgroup is frozen" });
      return node;
    }
    if (path.length && (pid === 1 || (DOCKER.test(process.command) && !process.command.includes("docker-proxy")))) { node.waits.push({ end: pid === 1 ? "it is the first program of the VM" : "it is a part of Docker", idle: true }); return node; }
    // Threads that wait for the same thing are shown once.
    const groups = new Map();
    for (const thread of process.threads.values()) {
      const { call, args, state } = thread, target = ["read", "write", "flock", "fcntl", "accept", "connect"].includes(call) ? this.file(process, args[0])?.target : call === "futex" ? "" : args[0];
      const key = `${state === "R" || thread.running ? "runs" : call} ${target}`;
      const group = groups.get(key);
      if (group) { group.threads.push(thread); } else groups.set(key, { threads: [thread] });
    }
    for (const { threads } of groups.values()) {
      const waits = await this.thread(process, threads, path);
      for (const one of [waits].flat()) node.waits.push(process.threads.size > 1 ? { threads: threads.length, tid: threads[0].tid, ...one } : one);
    }
    // Threads with a connection each, all to the same program
    const alike = new Map(), aim = one => JSON.stringify([one.text, one.end, one.any, one.on?.map(({ vm, pid }) => [vm, pid])]);
    for (const one of node.waits) { const first = alike.get(aim(one)); if (!first) alike.set(aim(one), { ...one, seen: new Set([one.tid]) }); else if (first.threads && !first.seen.has(one.tid)) { first.seen.add(one.tid); first.threads += one.threads; } }
    node.waits = [...alike.values()].map(({ seen, ...one }) => one);
    const { size } = process.threads;
    if (size > 1 && node.waits.every(({ helper }) => helper) && [...process.threads.values()].every(({ args }) => args[3] === 0n)) node.waits = [{ end: `all its ${size} threads wait for each other, without a limit: probably a DEADLOCK inside of the program` }];
    // First what leads to others, last what is only idle
    const weight = one => one.idle ? 2 : one.on ? 0 : 1;
    node.waits.sort((a, b) => weight(a) - weight(b));
    if (node.waits.some(one => !one.idle)) node.waits = node.waits.filter(one => !one.idle || !one.helper || one.threads > 1)
      .map(one => one.idle && one.helper ? { ...one, end: `${one.end}: idle workers, or a queue for something that is used up, such as a connection pool` } : one);
    return node;
  }

  circle(path, pid) {
    const round = path.slice(path.findIndex(one => one.pid === pid && one.why === this));
    if (round.some(({ any }) => any)) return `back at ${pid}, which can also go on with something else`;
    return round.every(({ firm }) => firm) ? `DEADLOCK: a circle, back at ${pid}` : `a circle, back at ${pid}: each waits until another one says something`;
  }

  file(process, fd) { return process.files.find(one => BigInt(one.fd) === fd); }

  // Goes on with others. link: how the circle is judged when it comes back, see circle()
  async follow(process, path, pids, link = {}, where = this) {
    const next = [...path, { pid: process.pid, why: this, ...link }], nodes = [];
    for (const pid of pids.slice(0, MANY)) nodes.push(await where.process(pid, next));
    return nodes;
  }

  async thread(process, threads, path) {
    const [thread] = threads, { state, call, args, wchan } = thread, { pid } = process;
    this.used.push(...state === "R" || thread.running || state === "Z" ? [] : [{ pid, thread }]);
    if (state === "Z" || state === "X") return { end: `it has ended, and its parent ${this.name(process.parent)} has not collected it` };
    if (state === "T") return { end: `it is stopped by a signal: tinydock exec "kill -CONT ${pid}"` };
    if (state === "t") return { end: "a debugger or strace holds it" };
    if (state === "R" || thread.running) return this.busy(process, thread);
    const file = this.file(process, args[0]), follow = (pids, link) => this.follow(process, path, pids, link);
    switch (call) {
      case "flock": case "fcntl": {
        const wait = this.locks.find(one => one.waits && one.pid === pid);
        if (!wait) return { end: `a lock on ${file?.target ?? "a file"}` };
        let holders = [this.locks.find(one => one.id === wait.id && !one.waits)?.pid];
        // Who took it can be gone, while a child still has the file open.
        if (!this.processes.has(holders[0]) || holders[0] === pid) {
          const text = await this.run("grep -H '^lock:' /proc/[0-9]*/fdinfo/*");
          holders = [...new Set(text.split("\n").filter(line => !line.includes("->") && line.includes(` ${wait.file} `)).map(line => Number(/^\/proc\/(\d+)/.exec(line)[1])))].filter(one => one !== pid);
        }
        const others = this.locks.filter(one => one.id === wait.id && one.waits).length;
        const what = `a lock on ${file?.target ?? wait.file}${others > 1 ? `, like ${count(others - 1, "other", "others")}` : ""}`;
        return holders.length ? { text: `${what}. This one has it:`, on: await follow(holders, { firm: true }) } : { end: `${what}, and it cannot be seen who has it` };
      }
      case "open": case "openat": {
        const name = await this.text(pid, args[call === "open" ? 0 : 1]), flags = args[call === "open" ? 1 : 2];
        if (!/fifo|partner/.test(wchan)) return { end: `the file system, to open ${name}${wchan ? ` (${wchan})` : ""}` };
        const other = (flags & 3n) === 1n ? "read" : "write", likely = await this.whoNames(name, process);
        const what = `somebody to open the named pipe ${name} to ${other}. Nobody has`;
        return likely.length ? { text: `${what}. Probably meant, as their files name it:`, on: await follow(likely) } : { end: what };
      }
      case "read": case "write": {
        if (!file) return { end: `a file, to ${call} it` };
        if (file.target.startsWith("socket:")) return this.socket(process, file.target, path, call);
        if (file.target.startsWith("pipe:") || /pipe/.test(wchan)) return this.pipe(process, file.target, call, follow);
        if (/^\/dev\/(tty|pts\/|console|hvc|ptmx)/.test(file.target) || /tty/.test(wchan)) return { end: `somebody to type in the terminal ${file.target}`, idle: true };
        if (/inotify|eventfd|signalfd|timerfd/.test(file.target)) return { end: `an event of the kernel (${file.target.replace("anon_inode:", "")})`, idle: true };
        return { end: `the disk or device, to ${call} ${file.target}${wchan ? ` (${wchan})` : ""}` };
      }
      case "connect": case "accept": return file ? this.socket(process, file.target, path, call) : { end: "a connection" };
      case "poll": case "select": case "epoll": return this.many(process, thread, path);
      case "nanosleep": return this.sleeps(process, args[0]);
      case "clock_nanosleep": return this.sleeps(process, args[2], args[0], args[1]);
      case "wait4": case "waitid": {
        const wanted = call === "waitid" ? args[0] === 1n ? args[1] : 0n : BigInt.asIntN(32, args[0]);
        let children = [...this.processes.values()].filter(one => one.parent === pid);
        if (wanted > 0n) children = children.filter(one => BigInt(one.threads.get(one.pid)?.inside ?? one.pid) === wanted);
        if (!children.length) return { end: "a child process that has just ended" };
        const more = children.length - MANY;
        return { text: `the end of ${children.length === 1 ? "this program, which it has started" : "one of the programs that it has started"}${more > 0 ? ` (${more} more not shown)` : ""}:`, on: await follow(children.map(({ pid }) => pid), { firm: children.length === 1, any: children.length > 1 }) };
      }
      case "futex": return this.futex(process, threads, path);
      case "fsync": return { end: `the disk, to store ${file?.target ?? "a file"}` };
      case "signal": return { end: "a signal", idle: true };
      default: return { end: state === "D" ? `the disk or another device (${wchan})` : `the kernel, in ${call}${wchan ? ` (${wchan})` : ""}` };
    }
  }

  name(pid) { const one = this.processes.get(pid); return one ? `${pid} (${short(one.command, 40)})` : String(pid); }

  async memory(pid, address, size) {
    if (!address) return Buffer.alloc(0);
    return Buffer.from((await this.run(`dd if=/proc/${pid}/mem bs=1 skip=${address} count=${size} | od -An -v -tx1`)).replace(/\s/g, ""), "hex");
  }
  async text(pid, address) {
    const bytes = await this.memory(pid, address, 300), end = bytes.indexOf(0);
    return bytes.toString("utf8", 0, end < 0 ? bytes.length : end);
  }

  async sleeps({ pid }, address, clock = 1n, flags = 0n) {
    const bytes = await this.memory(pid, address, 16);
    if (bytes.length < 16) return { end: "nothing: it sleeps", idle: true };
    const seconds = Number(bytes.readBigInt64LE(0)) + Number(bytes.readBigInt64LE(8)) / 1e9;
    const rest = Math.max(0, seconds - (clock === 0n ? this.now : this.uptime));
    return { end: `nothing: it sleeps by itself, ${flags & 1n ? `${rest.toFixed(1)} s more` : `for ${Number(seconds.toFixed(3))} s in all`}`, sleeps: true };
  }

  async futex(process, threads, path) {
    const { pid } = process, owners = [];
    for (const thread of threads.slice(0, 8)) {
      const bytes = await this.memory(pid, thread.args[0], 12);
      if (bytes.length < 12) continue;
      // The owner stands in the lock itself (musl, robust locks), or two fields after it (glibc, which has 2 there when others wait).
      const value = bytes.readUInt32LE(0), inside = value & 0x80000000 ? value & 0x3fffffff : value === 2 && thread.args[2] === 2n ? bytes.readInt32LE(8) : 0;
      const owner = inside > 0 && [...process.threads.values()].find(one => one.inside === inside);
      if (owner && owner !== thread) owners.push({ thread, owner });
    }
    if (!owners.length) return { end: "another thread of the same process", idle: true, helper: true };
    return Promise.all(owners.map(async ({ thread, owner }) => {
      let next = owners.find(one => one.thread === owner);
      for (let i = 0; next && i < owners.length; i++) {
        if (next.owner === thread) return { tid: thread.tid, end: `DEADLOCK: a lock that thread ${owner.tid} has, and that one waits for this thread in turn` };
        next = owners.find(one => one.thread === next.owner);
      }
      return { tid: thread.tid, text: `a lock that thread ${owner.tid} of the same process probably has`, end: owner.call === "futex" ? undefined : `thread ${owner.tid} is in ${owner.running || owner.state === "R" ? "its own code" : owner.call}` };
    }));
  }

  async pipe(process, target, call, follow, any) {
    const other = call === "read" ? "writes" : "reads";
    const holders = [...this.processes.values()].filter(one => one !== process && one.files.some(file => file.target === target && file[other])).map(({ pid }) => pid);
    const what = `${call === "read" ? "data from" : "room in"} the pipe ${target.replace(/^pipe:\[(\d+)\]$/, "$1")}`;
    if (!holders.length && any && process.files.some(file => file.target === target && file[other])) return { end: "its own threads", idle: true, helper: true };
    if (!holders.length) return { end: `${what}, but no other process has its other end open` };
    // A usual way to notice the end of the parent: all children share a pipe that nobody writes to.
    const readers = [...this.processes.values()].filter(one => one.files.some(file => file.target === target && file.reads));
    if (any && holders.length === 1 && holders[0] === process.parent && readers.length > 2) return { end: `the end of its parent ${process.parent}`, idle: true };
    // A shell keeps the ends that it gives to its programs.
    return follow(holders).then(on => ({ text: `${what}. The other end is open at:`, on }));
  }

  // Who has this path in a script, its arguments or its program: the best guess for the other
  // end of a named pipe. Those in the same container come first.
  async whoNames(name, process) {
    const all = [...this.processes.values()].filter(one => one !== process && one.pid !== process.parent && one.pid !== 1 && one.command && !one.command.startsWith("[") && !DOCKER.test(one.command) && !/^tdio /.test(one.command));
    const near = all.filter(({ network, container }) => container === process.container && network === process.network);
    const whole = `(^|[^A-Za-z0-9_./-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_./-]|$)`;
    for (const list of [near, all]) {
      if (!list.length) continue;
      const found = (await this.run(`for p in ${list.map(({ pid }) => pid).join(" ")}; do
tr '\\0' '\\n' </proc/$p/cmdline | grep -qE -- ${quote(whole)} && { echo $p; continue; }
{ tr '\\0' '\\n' </proc/$p/cmdline | tail -n +2 | head -20; echo /proc/$p/exe; } | while read -r a; do
case $a in ""|-*) continue ;; /proc/*) ;; /*) a=/proc/$p/root$a ;; *) a=/proc/$p/cwd/$a ;; esac
[ -f "$a" ] && grep -aqE -- ${quote(whole)} "$a" && { echo $p; break; }
done; done`)).split("\n").filter(Boolean).map(Number);
      if (found.length) return found;
    }
    return [];
  }

  holders(inode, except) { return [...this.processes.values()].filter(one => one.pid !== except && one.files.some(({ target }) => target === `socket:[${inode}]`)).map(({ pid }) => pid); }

  place({ ip, port }) {
    const name = this.containers.find(({ addresses }) => addresses.includes(ip))?.name ?? this.names.get(ip) ?? (ip === "10.0.2.2" ? "this computer" : undefined);
    return `${name ?? (ip.includes(":") ? `[${ip}]` : ip)}:${port}`;
  }

  tcp(process, target) { return this.sockets.get(process.network)?.tcp.find(({ inode }) => target === `socket:[${inode}]`); }
  // On the side that was called, the own port is one where somebody listens.
  called(process, { local }) { return this.sockets.get(process.network).tcp.some(one => one.state === LISTEN && one.local.port === local.port && [ANY, local.ip].includes(one.local.ip)); }

  async socket(process, target, path, call, link) {
    const one = this.tcp(process, target);
    if (!one) {
      const inode = target.replace(/\D/g, ""), space = this.sockets.get(process.network), name = space?.unix.get(inode), peer = space?.peers.get(inode);
      if (call === "accept") return { end: `a new connection${name ? ` on ${name}` : ""}`, idle: true };
      const holders = peer && peer !== "0" ? this.holders(peer, process.pid) : [];
      if (holders.length) return { text: `${call === "write" ? "room in" : "data from"} the socket ${space.unix.get(peer) ?? name ?? inode}. Its other end is at:`, on: await this.follow(process, path, holders, link) };
      if (peer && peer !== "0" && this.holders(peer).length) return { end: `${call === "write" ? "room in" : "data from"} a socket whose other end only it has itself` };
      return { end: `data on a socket that is not TCP${name ? ` (${name})` : ""}` };
    }
    if (one.state === LISTEN) return { end: `a new connection on port ${one.local.port}`, idle: true };
    const { local, remote } = one, to = this.place(remote);
    if (one.state === "02") return { end: `${to} to answer at all. It has not confirmed the connection` };
    const what = call === "write" ? `room to send more to ${to}, which has not taken ${one.sending} bytes yet` : call === "connect" ? `the connection to ${to}` : `data from ${to}`;
    let where = this, found = this.end(one);
    if (!found) for (const other of this.asked ??= await this.others()) if (!found && (found = other.end(one))) where = other;
    if (!found) return { end: `${what}. ${remote.ip === "10.0.2.2" ? "That is a program outside of the VM" : `The other end is not in ${this.vm ? "the cluster" : "this VM"}, or has just closed it`}` };
    const { space, entry, sure } = found, at = `The other end is ${sure ? "" : "probably "}at:`, next = pids => this.follow(process, path, pids, link, where);
    if (entry.inode === "0") {
      const listener = where.sockets.get(space).tcp.find(({ state, local }) => state === LISTEN && local.port === entry.local.port), holders = listener ? where.holders(listener.inode) : [];
      if (holders.length) return { text: `${what}. The connection is made, but the program there has not accepted it:`, on: await next(holders) };
      return { end: `${what}, whose program has closed the connection` };
    }
    const holders = where.holders(entry.inode, where === this ? process.pid : undefined);
    if (!holders.length) return { end: `${what}. ${where === this && this.holders(entry.inode).length ? "It has the other end itself" : "It cannot be seen who has the other end"}` };
    return { text: `${what}${entry.unread ? `, which has not read ${entry.unread} bytes that were sent to it` : ""}. ${at}`, on: await next(holders) };
  }

  // The other end of a connection can be in another network, that of a container. The address of
  // a service is known only on our side, and a swarm also changes ours. The ports stay.
  end(one) {
    const { local, remote } = one, all = [...this.sockets].flatMap(([space, { tcp }]) => tcp.filter(entry => entry !== one && entry.state !== LISTEN).map(entry => ({ space, entry })));
    const from = all.filter(({ entry }) => same(entry.remote, local)), exact = from.find(({ entry }) => same(entry.local, remote)) ?? from[0];
    if (exact) return { ...exact, sure: true };
    const alike = all.filter(({ entry }) => entry.remote.port === local.port && entry.local.port === remote.port);
    return alike.length === 1 ? alike[0] : undefined;
  }

  async many(process, { call, args }, path) {
    const { pid } = process;
    let fds = [], limit = -1;
    if (call === "epoll") {
      fds = [...(await this.run(`cat /proc/${pid}/fdinfo/${args[0]}`)).matchAll(/^tfd:\s*(\d+)/gm)].map(([, fd]) => Number(fd));
      limit = Number(BigInt.asIntN(32, args[3]));
    } else if (call === "poll") {
      const bytes = await this.memory(pid, args[0], Number(args[1] > 256n ? 256n : args[1]) * 8);
      for (let at = 0; at + 8 <= bytes.length; at += 8) if (bytes.readInt32LE(at) >= 0) fds.push(bytes.readInt32LE(at));
    } else {
      for (const set of [args[1], args[2]]) if (set) {
        const bytes = await this.memory(pid, set, Math.ceil(Number(args[0]) / 8));
        for (let fd = 0; fd < Number(args[0]); fd++) if (bytes[fd >> 3] & (1 << (fd & 7))) fds.push(fd);
      }
    }
    const listening = new Set(), clients = [], follow = [], others = new Set();
    for (const fd of new Set(fds)) {
      const { target } = process.files.find(one => one.fd === fd) ?? {};
      if (!target) continue;
      const tcp = target.startsWith("socket:") && this.tcp(process, target);
      if (tcp?.state === LISTEN) listening.add(tcp.local.port);
      else if (tcp && this.called(process, tcp)) clients.push(tcp);
      else if (tcp || target.startsWith("pipe:")) follow.push(target);
      else if (target.startsWith("socket:")) { const { unix, peers } = this.sockets.get(process.network) ?? {}, inode = target.replace(/\D/g, ""); if (peers?.get(inode) > 0) follow.push(target); else others.add(unix?.get(inode) ? `the socket ${unix.get(inode)}` : "a socket"); }
      else others.add(target.replace(/^anon_inode:\[?(\w+).*$/, "$1").replace(/^\/dev\/(pts\/|tty|console|hvc).*/, "the terminal"));
    }
    const at = limit > 0 ? `, for ${limit / 1000} s at most` : "";
    const idle = [listening.size && `new connections on port ${[...listening].join(", ")}`, clients.length && `${count(clients.length, "client")} to say something`, others.size && [...others].map(one => ({ eventfd: "its own threads", eventpoll: "its own events", timerfd: "a timer", signalfd: "signals", inotify: "changed files", pidfd: "a process" })[one] ?? one).join(", ")].filter(Boolean);
    if (!follow.length) return { end: `${idle.join(", or ") || (limit > 0 ? "a timer" : "an event")}${at}`, idle: true };
    const waits = [], more = follow.length + idle.length > 1;
    for (const target of [...new Set(follow)].slice(0, MANY)) {
      const link = { any: true };
      const one = target.startsWith("pipe:") ? await this.pipe(process, target, "read", pids => this.follow(process, path, pids, link), true) : await this.socket(process, target, path, "read", link);
      waits.push({ ...one, any: more });
    }
    if (follow.length > MANY) waits.push({ end: `${follow.length - MANY} more connections or pipes` });
    return waits;
  }

  // Wants the processor: a second look tells who gets it.
  async busy(process, thread) {
    const look = async () => new Map((await this.run("sleep 0.01; cat /proc/[0-9]*/stat")).split("\n").filter(Boolean).map(line => { const f = line.slice(line.lastIndexOf(")") + 2).split(" "); return [parseInt(line), Number(f[11]) + Number(f[12])]; }));
    this.load1 ??= (async () => { const before = await look(); await this.run("sleep 1"); const after = await look(); return [...after].map(([pid, ticks]) => ({ pid, used: ticks - (before.get(pid) ?? ticks) })); })();
    const all = await this.load1, sum = Math.max(100, all.reduce((sum, { used }) => sum + used, 0)), share = used => `${Math.round(100 * used / sum)}%`;
    const own = all.find(({ pid }) => pid === process.pid)?.used ?? 0, top = all.filter(({ pid }) => pid !== process.pid).sort((a, b) => b.used - a.used)[0];
    return { end: `nothing: it works, and got ${share(own)} of the processor in the last second${top?.used > sum / 10 ? `. ${this.name(top.pid)} got ${share(top.used)}` : ""}`, works: true };
  }
}

const label = ({ pid, vm, command, container }) => `${pid}  ${short(command) || "(unknown)"}${container ? `  in ${container}` : ""}${vm ? `  on VM ${vm}` : ""}`;
const idles = ({ waits }) => waits.every(({ idle }) => idle);
const WHOLE = /^(it |a debugger|nothing|all its|.*DEADLOCK|back at|a circle)/;
export function whyText({ processes, moved }) {
  const lines = [], shown = new Set();
  const show = (node, depth) => {
    const pad = "  ".repeat(depth), key = `${node.vm}/${node.pid}`, again = shown.has(key) && node.waits.some(({ on }) => on);
    lines.push(pad + label(node) + (again ? ", see above" : ""));
    if (again) return;
    shown.add(key);
    for (const { threads, tid, text, on, end, any } of node.waits) {
      const who = threads > 1 ? `${threads} threads ` : threads === undefined || tid === node.pid ? "" : `thread ${tid}: `;
      const what = `${threads > 1 ? "wait" : "waits"}${any ? ", among others" : ""} for`;
      if (text) lines.push(`${pad}  ${who}${what} ${text}`);
      if (end) lines.push(`${pad}  ${text ? "  " : WHOLE.test(end) ? who.replace(/threads $/, "threads: ") : who}${text || WHOLE.test(end) ? end.replace(/^nothing: /, "") : `${what} ${end}`}`);
      for (const one of on ?? []) show(one, depth + 1);
    }
  };
  // Those that only wait for work are of no interest, unless there is nothing else.
  const some = processes.filter(one => !idles(one)), idle = processes.filter(idles);
  for (const [i, node] of some.entries()) { if (i) lines.push(""); show(node, 0); }
  if (some.length && idle.length) lines.push("", `Only waiting for work: ${idle.map(({ pid, command }) => `${pid} (${short(command, 40)})`).join(", ")}`);
  if (!some.length) { for (const node of idle) show(node, 0); lines.push("", "They wait for work. None of them waits for another program."); }
  if (moved.length) lines.push("", `Went on while this looked: ${moved.join(", ")}. Run it again to be sure.`);
  return lines.join("\n");
}
