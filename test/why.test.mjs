import assert from "node:assert/strict";
import test from "node:test";
import { DUMP, Guest, hexAddress, Why, whyText } from "../lib/why.mjs";

const app = "a".repeat(64), db = "b".repeat(64);
const stat = (state, parent) => `1 (x) y) ${state} ${parent} 1 1 0 -1 0 0 0 0 0 5 5 0 0 0 0 1 0 1 0 0 0`;
// What the VM prints, for processes of { pid, parent, call, args, fds, network, id, state, wchan, command, threads }
function vm(processes, { locks = "", frozen = "", net = {}, memory = {}, answers = {} } = {}) {
  const threads = processes.flatMap(one => (one.threads ?? [{}]).map((thread, i) => ({ ...one, tid: one.pid + i, ...thread })));
  const each = (file, value) => threads.map(one => `${one.pid}/task/${one.tid}/${file}:${value(one)}`).join("\n");
  const dump = `@syscall
${each("syscall", ({ state, call = 202, args = [] }) => state === "R" ? "running" : [call, ...args, 0, 0, 0, 0, 0, 0].slice(0, 9).map((one, i) => i ? `0x${one.toString(16)}` : one).join(" "))}
@stat
${each("stat", ({ state = "S", parent = 1 }) => stat(state, parent))}
@ns
${each("status", ({ tid, inside = tid }) => `NSpid:\t${tid}\t${inside}`)}
@wchan
${each("wchan", ({ wchan = "0" }) => wchan)}
@ps
${processes.map(({ pid, id, command = "prog" }) => `  ${pid} 0::${id ? `/docker/${id}` : "/"} ${command}`).join("\n")}
@fd
${processes.map(({ pid, fds = {} }) => `${pid}/fd:\ntotal 0\n${Object.entries(fds).map(([fd, target]) => `l${{ r: "r-", w: "-w" }[target[0]] ?? "rw"}x------ 1 root root 64 Jan 1 00:00 ${fd} -> ${target.replace(/^[rw] /, "")}`).join("\n")}\n`).join("\n")}
@net
${processes.map(({ pid, network = "host" }) => `lrwxrwxrwx 1 root root 0 Jan 1 00:00 ${pid}/ns/net -> net:[${network}]`).join("\n")}
@locks
${locks}
@frozen
${frozen}
@uptime
100.0 50.0
1000000
@containers
${JSON.stringify([{ Id: app, Names: ["/app"], State: "running", NetworkSettings: { Networks: { n: { IPAddress: "172.18.0.2" } } } }, { Id: db, Names: ["/db"], State: "running", NetworkSettings: { Networks: { n: { IPAddress: "172.18.0.3" } } } }])}
`;
  return async script => {
    if (script === DUMP) return dump;
    if (script.startsWith("echo '@net")) return Object.entries(net).map(([space, lines]) => `@net:[${space}]\n${lines}`).join("\n");
    const [, pid, address] = /^dd if=\/proc\/(\d+)\/mem bs=1 skip=(\d+)/.exec(script) ?? [];
    if (pid) return (memory[`${pid} ${address}`] ?? Buffer.alloc(0)).toString("hex").replace(/../g, " $&");
    for (const [start, text] of Object.entries(answers)) if (script.startsWith(start)) return text;
    return "";
  };
}
const why = async (wanted, ...all) => (await new Why(vm(...all)).load()).explain(wanted);
const time = (seconds, more = 0) => { const bytes = Buffer.alloc(16); bytes.writeBigInt64LE(BigInt(seconds)); bytes.writeBigInt64LE(BigInt(more), 8); return bytes; };
const socket = (n, local, remote, state, inode, queue = "00000000:00000000") => `   ${n}: ${local} ${remote} ${state} ${queue} 00:00000000 00000000     0        0 ${inode} 1 0 100`;
const APP = "020012AC:C350", DB = "030012AC:1538", ANY = "00000000:0000"; // 172.18.0.2:50000, 172.18.0.3:5432

test("a chain goes from a request into another container, to a lock and its sleeping owner", async () => {
  const text = whyText(await why("app", [
    { pid: 10, id: app, network: "1", call: 0, args: [3], fds: { 3: "socket:[100]" }, command: "curl db" },
    { pid: 20, id: db, network: "2", call: 73, args: [5, 2], fds: { 4: "socket:[200]", 5: "/data/x.lock" }, command: "server" },
    { pid: 30, id: db, network: "2", call: 230, args: [1, 1, 4096], fds: { 5: "/data/x.lock" }, command: "backup" },
  ], {
    net: { 1: socket(0, APP, DB, "01", 100), 2: `${socket(0, "00000000:1538", ANY, "0A", 199)}\n${socket(1, DB, APP, "01", 200, "00000000:00000015")}` },
    locks: "1: FLOCK  ADVISORY  WRITE 30 fe:00:7 0 EOF\n1: -> FLOCK  ADVISORY  WRITE 20 fe:00:7 0 EOF",
    memory: { "30 4096": time(108, 5e8) },
  }));
  // The harness gives every call the same answer at the second look, that of nobody.
  assert.equal(text.split("\n\nWent on")[0], `10  curl db  in app
  waits for data from db:5432, which has not read 21 bytes that were sent to it. The other end is at:
  20  server  in db
    waits for a lock on /data/x.lock. This one has it:
    30  backup  in db
      it sleeps by itself, 8.5 s more`);
});

test("a circle of locks is a deadlock, one of connections is not called so", async () => {
  const locks = "1: FLOCK  ADVISORY  WRITE 2 fe:00:7 0 EOF\n1: -> FLOCK  ADVISORY  WRITE 3 fe:00:7 0 EOF\n2: FLOCK  ADVISORY  WRITE 3 fe:00:8 0 EOF\n2: -> FLOCK  ADVISORY  WRITE 2 fe:00:8 0 EOF";
  const files = { 3: "/a", 4: "/b" };
  assert.match(whyText(await why("2", [{ pid: 2, call: 73, args: [4], fds: files }, { pid: 3, call: 73, args: [3], fds: files }], { locks })), /DEADLOCK: a circle, back at 2/);
  const net = { host: `${socket(0, "0100007F:0050", "0100007F:C350", "01", 7)}\n${socket(1, "0100007F:C350", "0100007F:0050", "01", 8)}` };
  const round = whyText(await why("2", [{ pid: 2, call: 0, args: [3], fds: { 3: "socket:[7]" } }, { pid: 3, call: 0, args: [3], fds: { 3: "socket:[8]" } }], { net }));
  assert.match(round, /a circle, back at 2: each waits until another one says something/);
  assert.doesNotMatch(round, /DEADLOCK/);
});

test("the owner of a lock whose taker is gone is found by the open file", async () => {
  const text = whyText(await why("2", [{ pid: 2, call: 73, args: [3], fds: { 3: "/a" } }, { pid: 5, state: "T" }], {
    locks: "1: FLOCK  ADVISORY  WRITE 4 fe:00:7 0 EOF\n1: -> FLOCK  ADVISORY  WRITE 2 fe:00:7 0 EOF",
    answers: { "grep -H '^lock:'": "/proc/5/fdinfo/9:lock:\t1: FLOCK  ADVISORY  WRITE 4 fe:00:7 0 EOF\n/proc/2/fdinfo/3:lock:\t1: -> FLOCK  ADVISORY  WRITE 2 fe:00:7 0 EOF" },
  }));
  assert.match(text, /This one has it:\n {2}5 {2}prog\n {4}it is stopped by a signal: tinydock exec "kill -CONT 5"/);
});

test("paused containers, connections that nobody accepts, and hosts that do not answer", async () => {
  const processes = [
    { pid: 10, id: app, network: "1", call: 0, args: [3], fds: { 3: "socket:[100]" } },
    { pid: 11, id: app, network: "1", call: 42, args: [3], fds: { 3: "socket:[101]" } },
    { pid: 20, id: db, network: "2", call: 232, args: [4], fds: { 4: "anon_inode:[eventpoll]", 5: "socket:[199]" } },
  ];
  const net = { 1: `${socket(0, APP, DB, "01", 100)}\n${socket(1, "020012AC:C351", "0909090A:0050", "02", 101)}`, 2: `${socket(0, "00000000:1538", ANY, "0A", 199)}\n${socket(1, DB, APP, "01", 0)}` };
  const text = whyText(await why("app", processes, { net, frozen: `/sys/fs/cgroup/docker/${db}/cgroup.freeze` }));
  assert.match(text, /has not accepted it:\n {2}20 {2}prog {2}in db\n {4}it is paused: docker unpause db/);
  assert.match(text, /waits for 10\.9\.9\.9:80 to answer at all/);
  const idle = whyText(await why("db", processes, { net, answers: { "cat /proc/20/fdinfo/4": "tfd:        5 events: 19" } }));
  assert.match(idle, /waits for new connections on port 5432\n\nThey wait for work/);
});

test("a program that waits for itself is not idle", async () => {
  const text = whyText(await why("2", [{ pid: 2, call: 45, args: [3], fds: { 3: "socket:[7]", 4: "socket:[8]" } }], { net: { host: "u_str ESTAB 0 0 * 7 * 8\nu_str ESTAB 0 0 * 8 * 7" } }));
  assert.match(text, /waits for data from a socket whose other end only it has itself/);
  assert.doesNotMatch(text, /They wait for work/);
});

test("in a cluster, a chain goes on in the other VM, also behind the address of a service", async () => {
  // The swarm gives the caller another address on the way (10.0.0.6), and leaves the ports.
  const one = vm([{ pid: 10, id: app, network: "1", call: 0, args: [3], fds: { 3: "socket:[100]" } }], { net: { 1: socket(0, "0C00000A:9DEC", "0900000A:1B58", "01", 100) } });
  const two = vm([{ pid: 10, id: db, network: "1", state: "T", fds: { 4: "socket:[100]" } }], { net: { 1: `${socket(0, "00000000:1B58", ANY, "0A", 9)}\n${socket(1, "0A00000A:1B58", "0600000A:9DEC", "01", 100, "00000000:00000002")}` } });
  const names = new Map([["10.0.0.9", "back"]]), other = await new Why(two, { vm: 1, names }).load();
  const text = whyText(await (await new Why(one, { vm: 2, names, others: async () => [other] }).load()).explain("app"));
  assert.match(text, /^10 {2}prog {2}in app {2}on VM 2\n {2}waits for data from back:7000, which has not read 2 bytes .* is probably at:\n {2}10 {2}prog {2}in db {2}on VM 1\n {4}it is stopped by a signal/);
  // And back again: the same process in the first VM closes the circle, and threads with the same aim are one line.
  const both = [{ pid: 5, id: app, network: "1", threads: [{ call: 0, args: [3] }, { call: 0, args: [4] }], fds: { 3: "socket:[100]", 4: "socket:[101]" } }], twoWay = [{ pid: 5, id: db, network: "1", call: 0, args: [3], fds: { 3: "socket:[200]" } }];
  const a = new Why(vm(both, { net: { 1: `${socket(0, "0C00000A:9DEC", "0900000A:1B58", "01", 100)}\n${socket(1, "0C00000A:9DED", "0900000A:1B58", "01", 101)}` } }), { vm: 1, others: async () => [b] });
  const b = new Why(vm(twoWay, { net: { 1: `${socket(0, "0A00000A:1B58", "0600000A:9DEC", "01", 200)}\n${socket(1, "0A00000A:1B58", "0600000A:9DED", "01", 200)}` } }), { vm: 2, others: async () => [a] });
  await Promise.all([a.load(), b.load()]);
  const round = whyText(await a.explain("app"));
  assert.match(round, /^5 {2}prog {2}in app {2}on VM 1\n {2}2 threads wait for data[^\n]*\n {2}5 {2}prog {2}in db {2}on VM 2\n[^]*5 {2}prog {2}in app {2}on VM 1\n {6}a circle, back at 5/);
  // The pods of Kubernetes are processes in the container of their node.
  const uid = "12345678-1234-1234-1234-123456789abc";
  const pods = new Why(vm(both.map(one => ({ ...one, id: `${app}/kubepods/besteffort/pod${uid}/${db}` }))), { pods: new Map([[uid, "web-1"]]), names: new Map([["10.0.0.9", "orders"]]) });
  assert.match(whyText(await (await pods.load()).explain("web-1")), /^5 {2}prog {2}in web-1\n/);
  const alone = whyText(await (await new Why(one, { vm: 2, names }).load()).explain("app"));
  assert.match(alone, /The other end is not in the cluster/);
});

test("pipes lead to who writes, and not to every program that Docker started", async () => {
  const text = whyText(await why("5", [
    { pid: 1, call: 61, args: [0xffffffff], command: "init" }, { pid: 4, call: 61, args: [0xffffffff], command: "dockerd --x" },
    { pid: 5, parent: 4, call: 0, args: [0], fds: { 0: "r pipe:[9]", 1: "w pipe:[8]" } }, { pid: 6, call: 35, args: [64], fds: { 1: "w pipe:[9]" } }, { pid: 7, call: 0, fds: { 0: "r pipe:[9]", 2: "w pipe:[9]" }, command: "dockerd" },
  ], { memory: { "6 64": time(3) } }));
  assert.match(text, /data from the pipe 9\. The other end is open at:\n {2}6 {2}prog\n {4}it sleeps by itself, for 3 s in all\n {2}7 {2}dockerd\n {4}waits for it is a part of Docker|it is a part of Docker/);
});

test("threads: one that has the lock, a circle, and a whole program that stands still", async () => {
  const lock = (value, owner = 0) => { const bytes = Buffer.alloc(12); bytes.writeUInt32LE(value, 0); bytes.writeInt32LE(owner, 8); return bytes; };
  const futex = (at, inside) => ({ call: 202, args: [at, 128, 2], inside });
  const threads = [futex(100, 1), futex(200, 8)];
  assert.match(whyText(await why("50", [{ pid: 50, threads }], { memory: { "50 100": lock(2, 8), "50 200": lock(2, 1) } })), /DEADLOCK: a lock that thread 51 has/);
  assert.match(whyText(await why("50", [{ pid: 50, threads }])), /all its 2 threads wait for each other, without a limit: probably a DEADLOCK/);
  assert.match(whyText(await why("50", [{ pid: 50, threads: [threads[0], { call: 0, args: [0], inside: 8, wchan: "n_tty_read" }], fds: { 0: "/dev/pts/0" } }], { memory: { "50 100": lock(2, 8) } })), /probably has\n.*thread 51 is in read/);
});

test("names that do not exist say so, and addresses are read as the kernel writes them", async () => {
  await assert.rejects(why("nope", [{ pid: 2 }]), /no container nope\. These are: app, db/);
  await assert.rejects(why("77", [{ pid: 2 }]), /no process 77/);
  await assert.rejects(why("app", [{ pid: 2 }]), /app is not running/);
  assert.deepEqual(hexAddress("0000000000000000FFFF0000030012AC:1538"), { ip: "172.18.0.3", port: 5432 });
  assert.deepEqual(hexAddress("00000000000000000000000001000000:0050"), { ip: "::1", port: 80 });
  assert.deepEqual(hexAddress("00000000000000000000000000000000:0050"), { ip: "0.0.0.0", port: 80 });
});

test("questions to the VM wait for each other", async () => {
  const guest = Object.assign(Object.create(Guest.prototype), { text: "", input: { write(script) { setTimeout(() => { guest.text += `${/echo (\w)/.exec(script)[1]}\n@@end\n`; guest.check(); }, 5); } } });
  assert.deepEqual(await Promise.all([guest.run("echo a"), guest.run("echo b")]), ["a", "b"]);
});
