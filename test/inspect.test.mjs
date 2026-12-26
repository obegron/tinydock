import test from "node:test";
import assert from "node:assert/strict";
import { describe, facts, netLines, netText, traceCall, traceFailed, traceLater, traceNoise, traceScript, watchedLines } from "../lib/inspect.mjs";
import { closest, mebibytes, splitCommand } from "../lib/cli.mjs";
import { duration, table } from "../lib/vms.mjs";

const id = "a6e96bae5f2d89543907d8f02270d8cd47a1c1845106abb9f8de76f35fc41e07", dead = "b".repeat(64);
const stat = (pid, name, user) => `${pid} (${name}) S 1 1 1 0 -1 0 0 0 0 0 ${user} 0 0 0 20 0 1 0 0 0`;
const report = `@stat1
cpu  100 0 0 900 0 0 0 0 0 0
${stat(7, "a (b) c", 10)}
@stat2
cpu  150 0 0 950 0 0 0 0 0 0
${stat(7, "a (b) c", 35)}
@memory
MemTotal:        1000 kB
MemAvailable:      50 kB
@disk
/dev/vda 2000 500 1500 25% /var/lib/docker
@uptime
61.5 10.0
@processes
    7     1 Ss    2048      60 do_epoll_wait            0::/docker/${id} server --port 80
    9     1 D     1024      60 folio_wait               0::/ dd if=/dev/vda
   12     2 I        0      60 -                        0::/ [kworker/0:1]
@kernel
<3>[   40.1] Out of memory: Killed process 5 (java)
@listen
LISTEN 0 4096 *:2375 *:* users:(("dockerd",pid=116,fd=5))
@containers
${JSON.stringify([{ Id: id, Names: ["/web"], Image: "nginx", State: "running", Status: "Up 1 minute", Ports: [{ PublicPort: 8080, PrivatePort: 80, Type: "tcp" }] },
  { Id: dead, Names: ["/db"], Image: "postgres", State: "exited", Status: "Exited (137) 2 minutes ago", Ports: [] }])}
@end
`;

test("inspect gives each container its processes, and says what looks wrong", () => {
  const { containers: [web, db], processes, problems, cpu, listening } = facts(report);
  assert.equal(cpu, 50);
  assert.deepEqual([web.name, web.cpu, web.memory, web.processes, web.ports], ["web", 25, 2 ** 21, 1, ["8080->80/tcp"]]);
  assert.equal(db.processes, 0);
  assert.equal(processes[0].waits, "do_epoll_wait");
  assert.equal(processes[0].command, "server --port 80");
  assert.deepEqual(listening, [{ address: "*:2375", program: "dockerd" }]);
  assert.deepEqual(problems.map(text => text.split(/[ :]/)[0]), ["container", "the", "process", "kernel"]);
  assert.match(describe({ name: "tinydock", ...facts(report) }, table, duration), /tinydock: up 1 min, CPU 50%.*\n\nCONTAINER.*\nweb .*8080->80\/tcp/);
  assert.throws(() => facts(report.replace("@end\n", "")), /not complete/);
});

test("net shows one line for each connection, with names", () => {
  const line = netLines(), at = "2026-12-26 08:47:03.811610";
  const events = `${JSON.stringify([{ Id: id, Names: ["/cli"], NetworkSettings: { Networks: { app: { IPAddress: "172.18.0.3" } } } }, { Id: dead, Names: ["/web"], NetworkSettings: { Networks: { app: { IPAddress: "172.18.0.2" } } } }])}
@${id}
${at} veth3 P   IP 172.18.0.3.39644 > 172.18.0.2.80: Flags [S], seq 1, win 64240, length 0
${at} vetha Out IP 172.18.0.3.39644 > 172.18.0.2.80: Flags [S], seq 1, win 64240, length 0
${at} vetha P   IP 172.18.0.2.80 > 172.18.0.3.39644: Flags [S.], seq 2, ack 1, length 0
${at} veth3 Out IP 172.18.0.2.80 > 172.18.0.3.39644: Flags [S.], seq 2, ack 1, length 0
${at} eth0  Out IP 10.0.2.15.26264 > 192.168.0.27.53: 60899+ A? example.com. (29)
${at} eth0  Out IP 10.0.2.15.23517 > 192.168.0.27.53: 1238+ AAAA? example.com. (29)
${at} eth0  In  IP 192.168.0.27.53 > 10.0.2.15.26264: 60899 2/0/0 A 104.20.23.154, A 172.66.147.243 (61)
${at} veth3 P   IP 172.18.0.3.58954 > 172.66.147.243.80: Flags [S], seq 3, length 0
${at} eth0  Out IP 10.0.2.15.58954 > 172.66.147.243.80: Flags [S], seq 3, length 0
${at} eth0  In  IP 172.66.147.243.80 > 10.0.2.15.58954: Flags [S.], seq 4, ack 3, length 0
${at} veth3 Out IP 172.66.147.243.80 > 172.18.0.3.58954: Flags [S.], seq 4, ack 3, length 0
${at} eth0  Out IP 10.0.2.15.26036 > 192.168.0.27.53: 24264+ A? example.org. (29)
${at} eth0  In  IP 192.168.0.27.53 > 10.0.2.15.26036: 24264 NXDomain 0/0/0 (29)
${at} veth3 P   IP 172.18.0.3.44254 > 172.18.0.2.81: Flags [S], seq 5, length 0
${at} vetha P   IP 172.18.0.2.81 > 172.18.0.3.44254: Flags [R.], seq 0, ack 6, win 0, length 0
${at} eth0  Out IP 10.0.2.15.50000 > 9.9.9.9.443: Flags [S], seq 5, length 0
${at} eth0  In  IP 9.9.9.9.443 > 10.0.2.15.50000: Flags [S.], seq 5, length 0`.split("\n").map(line).filter(Boolean);
  assert.deepEqual(events.map(event => [event.from, event.result, netText(event).slice(39)]), [
    ["cli", "open", "web:80 (172.18.0.2)"], ["cli", "open", "example.com:80 (172.66.147.243)"], ["DNS", "no name", "example.org"], ["cli", "refused", "web:81 (172.18.0.2)"]]);
});

test("trace gives calls in parts", () => {
  assert.deepEqual(traceCall('[pid   479] 1798285851.729382 openat(AT_FDCWD, "/etc/x", O_RDONLY) = -1 ENOENT (No such file or directory) <0.000021>'),
    { time: "2026-12-26T11:50:51.729Z", pid: 479, call: "openat", args: 'AT_FDCWD, "/etc/x", O_RDONLY', result: "-1", error: "ENOENT", seconds: 0.000021 });
  assert.deepEqual(traceCall("# 12 waits in do_epoll_wait: nginx: worker "), { pid: 12, waits: "do_epoll_wait", command: "nginx: worker" });
});

test("names of containers cannot become part of the script", () => {
  for (const container of ["x'; reboot; '", "$(reboot)", "a b", "-x", ""]) assert.throws(() => traceScript({ container }), /not a container's name/);
  assert.match(traceScript({ container: "my_app.web-1" }), /containers\/my_app\.web-1\/json/);
  assert.equal(traceNoise('08:47:03.840823 wait4(-1, 0x7ffe, WNOHANG, NULL) = -1 ECHILD'), true);
  assert.equal(traceNoise('[pid   479] 08:47:03.729382 open("/etc/hosts", O_RDONLY) = 3'), false);
});

test("sizes, commands and typing mistakes", () => {
  assert.deepEqual(["2048", "2g", "1.5G", "512m", "x", "1.3m"].map(mebibytes), [2048, 2048, 1536, 512, NaN, NaN]);
  assert.deepEqual(splitCommand(["--jit", "--", "a", "--", "b"]), { args: ["--jit"], command: ["a", "--", "b"] });
  assert.equal(closest("snapshto", ["list", "snapshot"]), "snapshot");
  assert.equal(closest("docker", ["list", "exec"]), undefined);
});

test("a command begins when the program watches, and every line stays whole", () => {
  const seen = [];
  const add = watchedLines(() => seen.push("begin"), line => seen.push(line));
  for (const piece of ["# 7 waits in fut", "ex: app\nopen(\"/a@watch", "ing\n\", O_RDONLY) = 3\nstrace: Exit of unknown pid 9 ignored\nlast\n@watching\n", "part"]) add(piece);
  assert.deepEqual(seen, ["# 7 waits in futex: app", "begin", 'open("/a", O_RDONLY) = 3', "last"]);

  const net = [];
  const next = watchedLines(() => net.push("begin"), line => net.push(line));
  next("@id\ntcpdump: data link type LINUX_SLL2\nlistening on any, link-type\n12:00 IP a\n3 packets captured\n");
  assert.deepEqual(net, ["@id", "begin", "12:00 IP a"]);
});

test("a call that goes on later is no failure", () => {
  assert.equal(traceLater('10:00:00.1 connect(3, {}, 16) = -1 EINPROGRESS (Operation in progress) <0.0001>'), true);
  assert.equal(traceLater('10:00:00.1 open("/data/x", O_RDONLY) = -1 ENOENT (No such file or directory) <0.0001>'), false);
  assert.equal(traceFailed('10:00:00.1 open("/data/x", O_RDONLY) = -1 ENOENT (No such file or directory) <0.0001>'), true);
  assert.equal(traceFailed('10:00:00.1 open("/data/x", O_RDONLY) = 3</data/x> <0.0001>'), false);
  assert.match(traceScript({ container: "web", restart: true }), /cgroup\.freeze[^]*exec strace -f -q/);
});
