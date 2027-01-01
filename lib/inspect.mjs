// What a running VM can say about itself, for tinydock inspect, trace and net.
import { plain } from "./plain.mjs";

// Two looks at the CPU times, a second apart. Docker's API answers much
// faster than the docker command starts.
export const REPORT = `cpu() { cat /proc/[0-9]*/stat 2>/dev/null; }
echo @stat1; head -1 /proc/stat; cpu
sleep 1
echo @stat2; head -1 /proc/stat; cpu
echo @memory; cat /proc/meminfo
echo @disk; df -kP /var/lib/docker / | tail -n +2 | head -1
echo @uptime; cat /proc/uptime
echo @processes; ps -eo pid=,ppid=,stat=,rss=,etimes=,wchan:24=,cgroup:200=,args=
echo @kernel; dmesg -r | grep -E '^<[0-4]>' | tail -20
echo @listen; ss -Htlnp
echo @containers; [ -S /var/run/docker.sock ] && wget -qO- -Y off -T 10 'http://127.0.0.1:2375/containers/json?all=1'
echo; echo @end`;

export function facts(text) {
  const parts = {};
  let part;
  for (const line of text.split("\n")) {
    if (/^@\w+$/.test(line)) part = parts[line.slice(1)] = []; else part?.push(line);
  }
  if (!parts.end) throw new Error("the report of the VM is not complete");
  const times = lines => {
    const [, ...all] = lines[0].trim().split(/\s+/).map(Number), used = new Map();
    for (const line of lines.slice(1)) {
      // The name is in parentheses, and can hold spaces and parentheses.
      const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
      if (fields.length > 13) used.set(parseInt(line), Number(fields[11]) + Number(fields[12]));
    }
    return { total: all.slice(0, 8).reduce((a, b) => a + b, 0), idle: all[3] + all[4], used };
  };
  const before = times(parts.stat1), after = times(parts.stat2), ticks = Math.max(1, after.total - before.total);
  const share = value => Math.max(0, Math.round(1000 * value / ticks) / 10);
  let containers = [];
  try { containers = JSON.parse(parts.containers.join("\n")); } catch {}
  containers = containers.map(({ Id, Names, Image, State, Status, Ports }) => ({ name: (Names[0] ?? Id.slice(0, 12)).replace(/^\//, ""), id: Id, image: Image, state: State, status: Status,
    ports: [...new Set(Ports.map(({ PublicPort, PrivatePort, Type }) => (PublicPort ? `${PublicPort}->` : "") + `${PrivatePort}/${Type}`))], cpu: 0, memory: 0, processes: 0 }));
  const processes = parts.processes.flatMap(line => {
    const [, pid, parent, state, rss, seconds, waits, cgroup, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    if (!pid) return [];
    const container = containers.find(({ id }) => cgroup.includes(id));
    const item = { pid: +pid, parent: +parent, container: container?.name, state, waits: waits === "-" ? undefined : waits, seconds: +seconds,
      cpu: share((after.used.get(+pid) ?? 0) - (before.used.get(+pid) ?? after.used.get(+pid) ?? 0)), memory: rss * 1024, command };
    // This report, and the program that started it
    if (/^(tdio (exec|agent) |sh -c cpu\(\)|ps -eo pid=,ppid=)/.test(command)) item.own = true;
    if (container) { container.cpu = Math.round((container.cpu + item.cpu) * 10) / 10; container.memory += item.memory; container.processes++; }
    return [item];
  });
  const memory = Object.fromEntries(parts.memory.map(line => /^(\w+):\s+(\d+)/.exec(line)?.slice(1)).filter(Boolean).map(([key, value]) => [key, value * 1024]));
  const [, size, used] = parts.disk[0]?.trim().split(/\s+/).map(Number) ?? [];
  const kernel = parts.kernel.filter(Boolean).map(line => line.replace(/^<\d+>/, ""));
  const report = {
    seconds: Math.floor(parseFloat(parts.uptime[0])), cpu: Math.round(10 * (100 - share(after.idle - before.idle))) / 10,
    memory: { total: memory.MemTotal, used: memory.MemTotal - memory.MemAvailable }, disk: { total: size * 1024, used: used * 1024 },
    containers, processes, kernel,
    listening: parts.listen.map(line => { const f = line.trim().split(/\s+/); return f[3] && { address: f[3], program: /"([^"]+)"/.exec(f[5])?.[1] }; }).filter(Boolean),
  };
  return { ...report, problems: problems(report) };
}

function problems({ cpu, containers, processes, memory, disk, kernel }) {
  const found = [];
  if (cpu > 95) {
    const [top] = processes.filter(({ own }) => !own).sort((a, b) => b.cpu - a.cpu);
    found.push(`the processor is fully busy${top?.cpu > 20 ? `, ${Math.round(top.cpu)}% of it with process ${top.pid}${top.container ? ` in ${top.container}` : ""}` : ""}. A VM has one, so health checks and requests with short limits can fail`);
  }
  for (const { name, state, status } of containers) {
    const code = /^Exited \((\d+)\)/.exec(status)?.[1];
    if (code && code !== "0" && code !== "143") found.push(`container ${name} ended with exit code ${code}${code === "137" ? " (killed, perhaps for its memory)" : ""}: docker logs ${name}`);
    if (state === "restarting") found.push(`container ${name} starts again and again: docker logs ${name}`);
    if (state === "dead" || /\(unhealthy\)/.test(status)) found.push(`container ${name} is ${state === "dead" ? "dead" : "unhealthy"}`);
  }
  if (memory.used > 0.93 * memory.total) found.push("the VM's memory is almost full. Start it with a larger --mem");
  if (disk.used > 0.93 * disk.total) found.push("the space for Docker's data is almost full");
  for (const { pid, state, waits, command, seconds } of processes) {
    // The agent of tinydock always waits for the next request.
    if (/^D/.test(state) && seconds > 5 && !/^(\[|tdio )/.test(command)) found.push(`process ${pid} waits for a file or disk${waits ? ` (${waits})` : ""}: ${command.slice(0, 60)}`);
  }
  for (const line of kernel) if (/out of memory|oom-kill|killed process|I\/O error|EXT4-fs error|hung_task|blocked for more|segfault|BUG:|Oops/i.test(line)) found.push(`kernel: ${line}`);
  return found;
}

const mib = bytes => `${Math.round(bytes / 2 ** 20)} MiB`;
export function describe({ name, seconds, cpu, memory, disk, containers, processes, problems }, table, duration) {
  const lines = [`${name}: up ${duration(seconds * 1000)}, CPU ${Math.round(cpu)}%, memory ${mib(memory.used)} of ${mib(memory.total)}, Docker's data ${mib(disk.used)} of ${mib(disk.total)}`];
  if (containers.length) {
    lines.push("", table([["CONTAINER", "STATUS", "CPU", "MEMORY", "PROCESSES", "PORTS"],
      ...containers.map(item => [item.name, item.status, `${Math.round(item.cpu)}%`, mib(item.memory), item.processes, item.ports.join(" ")])]));
  }
  // The kernel's own have no memory.
  const busiest = processes.filter(({ memory, own }) => memory && !own).sort((a, b) => b.cpu - a.cpu || b.memory - a.memory).slice(0, 8);
  lines.push("", table([["PID", "CONTAINER", "STATE", "CPU", "MEMORY", "PROCESS"],
    ...busiest.map(item => [item.pid, item.container ?? "-", STATES[item.state[0]] ?? item.state, `${Math.round(item.cpu)}%`, mib(item.memory), item.command.slice(0, 70)])]));
  lines.push("", problems.length ? "Look at:\n" + problems.map(text => "  " + text).join("\n") : "No container has failed, and the kernel reports no errors. This does not see failed\nconnections (tinydock net) or errors that a program hides (tinydock trace NAME --errors).");
  return plain(lines.join("\n"));
}
const STATES = { R: "running", S: "waiting", D: "disk", Z: "ended", T: "stopped", t: "traced" };

export function findContainer(name) {
  // Docker's own rule for names. It also keeps the name from being more than that in the script.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error(`${name} is not a container's name`);
  return `json=$(wget -qO- -Y off -T 10 http://127.0.0.1:2375/containers/${name}/json 2>/dev/null)
id=$(printf %s "$json" | sed -n 's/^{"Id":"\\([0-9a-f]*\\)".*/\\1/p')
[ -n "$id" ] || { echo "there is no container ${name}" >&2; exit 1; }`;
}

export function traceScript({ container, pid, errors, all, count, seconds, json, restart }) {
  const what = all || count ? "" : "-e trace=%file,%network,%process";
  const options = [count ? "-c" : `${json ? "-ttt" : "-tt"} -T -yy -s 100`, errors && !restart && "-Z", what].filter(Boolean).join(" ");
  const tracer = `${count ? `timeout -s INT ${Number(seconds)} ` : ""}strace -f -q ${options} "$@" 2>&1`;
  // Says when strace has attached to the last one. strace's own message for that
  // can come in the middle of a line.
  const attached = then => `for last in $pids; do :; done
( i=0; until grep -q "^TracerPid:.*[1-9]" /proc/$last/status || [ $i -ge 100 ]; do i=$((i + 1)); usleep 50000; done; echo ${WATCHING}; ${then} ) 2>/dev/null &`;
  // The container's group is stopped when it appears, until strace is there. What
  // comes before the program itself (crun's preparations) is not shown.
  if (restart) return `${findContainer(container)}
group=/sys/fs/cgroup/docker/$id docker=http://127.0.0.1:2375/containers/$id
wget -qO- --post-data= -Y off -T 30 "$docker/stop?t=5" >/dev/null 2>&1
i=0; while [ -d $group ]; do i=$((i + 1)); [ $i -lt 200 ] || { echo "cannot stop ${container}" >&2; exit 1; }; usleep 50000; done
wget -qO- --post-data= -Y off -T 60 "$docker/start" >/dev/null 2>&1 & starter=$!
until read first <$group/cgroup.procs && [ -n "$first" ]; do kill -0 $starter || [ -d $group ] || { echo "cannot start ${container}. See docker logs ${container}" >&2; exit 1; }; done 2>/dev/null
echo 1 >$group/cgroup.freeze
pids=$(cat $group/cgroup.procs)
set --; for p in $pids; do set -- "$@" -p $p; done
${attached("echo 0 >$group/cgroup.freeze")}
exec ${tracer}`;
  const find = pid ? `[ -d /proc/${pid} ] || { echo "there is no process ${pid}" >&2; exit 1; }; pids=${pid}` : `${findContainer(container)}
pids=$(grep -ls "$id" /proc/[0-9]*/cgroup | cut -d/ -f3)
[ -n "$pids" ] || { echo "${container} is not running" >&2; exit 1; }`;
  return `${find}
set --; for p in $pids; do
  set -- "$@" -p $p
  echo "# $p waits in $(cat /proc/$p/wchan 2>/dev/null): $(tr '\\0' ' ' </proc/$p/cmdline | cut -c1-100)"
done
${attached(":")}
exec ${tracer}`;
}

// Prints the containers' addresses, then packets that open or refuse a
// connection, and the answers of DNS servers.
export function netScript(container) {
  return `${container ? findContainer(container) : "id="}
wget -qO- -Y off -T 10 'http://127.0.0.1:2375/containers/json' 2>/dev/null; echo
echo "@$id"
exec tcpdump -i any -n -l -tttt -s 600 '(tcp[tcpflags] & (tcp-syn|tcp-rst) != 0) or (udp and not port 67 and not port 68)' 2>&1`;
}

// Turns those lines into one event for each connection, when it is answered. A
// container's port number stays the same on its way out of the VM, so what is
// seen on several network devices is one connection.
export function netLines() {
  let addresses, only;
  const names = new Map(), asked = new Map(), seen = new Map();
  const of = ip => addresses.get(ip);
  const place = (ip, port) => ({ host: of(ip)?.name ?? names.get(ip) ?? ip, port: Number(port), address: ip });

  const source = ip => of(ip)?.name ?? (ip === "10.0.2.2" ? "this computer" : ip.startsWith("10.0.2.") ? "VM" : ip);

  function dns(time, client, answer) {
    const key = client + " " + parseInt(answer), question = asked.get(key);
    if (!question) return;
    asked.delete(key);
    for (const [, ip] of answer.matchAll(/\bA (\d+\.\d+\.\d+\.\d+)/g)) names.set(ip, question);
    // Docker asks for the containers, so it does not say which one it was.
    if (/ (NXDomain|Refused|ServFail)/.test(answer)) return { time, from: "DNS", result: "no name", host: question };
  }

  return text => {
    if (!addresses) {
      addresses = new Map();
      let list = [];
      try { list = JSON.parse(text); } catch {}
      for (const { Id, Names, NetworkSettings } of list ?? []) {
        for (const { IPAddress } of Object.values(NetworkSettings?.Networks ?? {})) if (IPAddress) addresses.set(IPAddress, { id: Id, name: Names[0].slice(1) });
      }
      return;
    }
    if (text.startsWith("@")) { only = text.slice(1); return; }
    const [, day, clock, a, aPort, b, bPort, rest] = /^(\S+) (\d\d:\d\d:\d\d\.\d{3})\d* .*?\bIP (\d+\.\d+\.\d+\.\d+)\.(\d+) > (\d+\.\d+\.\d+\.\d+)\.(\d+): (.*)$/.exec(text) ?? [];
    if (!clock) return;
    const time = `${day}T${clock}Z`; // the VM uses UTC
    if (bPort === "53") {
      const [, id, name] = /^(\d+)\+?.*? A\? (\S+?)\.? \(/.exec(rest) ?? [];
      if (id) asked.set(`${a}.${aPort} ${id}`, name);
      if (asked.size > 1000) asked.delete(asked.keys().next().value);
      return;
    }
    if (aPort === "53") return dns(time, `${b}.${bPort}`, rest);
    const flags = /^Flags \[([^\]]*)\]/.exec(rest)?.[1];
    if (!flags) return;
    if (flags === "S") {
      const key = `${aPort} ${b}:${bPort}`, before = seen.get(key), now = Date.parse(`${day}T${clock}Z`);
      // Linux asks again after a second. The same packet on other devices comes at once.
      if (before && !before.answered && !before.waits && now - before.at > 800) {
        before.waits = true;
        if (!only || [of(a)?.id, of(before.from)?.id, of(b)?.id].includes(only)) return { time, from: source(before.from), result: "no answer", ...place(b, bPort) };
      }
      // The relay's own connections to the VM, before Docker sends them on
      if (seen.has(key) || (a === "10.0.2.2" && b.startsWith("10.0.2."))) return;
      seen.set(key, { from: a, at: now, answered: false });
      if (seen.size > 5000) seen.delete(seen.keys().next().value);
      return;
    }
    // From the other end: open, or refused before it was
    const one = seen.get(`${bPort} ${a}:${aPort}`);
    if (!one || one.answered || (flags !== "S." && !flags.includes("R"))) return;
    one.answered = true;
    if (only && ![of(one.from)?.id, of(a)?.id].includes(only)) return;
    return { time, from: source(one.from), result: flags === "S." ? "open" : "refused", ...place(a, aPort) };
  };
}

// The first line that says that a program watches now, and its other messages
const WATCHING = "@watching", OWN = /(@watching|strace: Exit of unknown pid \d+ ignored)$/;
export const watcherNoise = text => /^(listening on|tcpdump: )|^\d+ packets? /.test(text);

// Puts pieces of output together to lines, without what strace says itself. watching() is called once, when the
// program says that it watches. That can stand in the middle of a line.
export function watchedLines(watching, line) {
  let rest = "", begun = false;
  return text => {
    rest += text;
    for (let end; (end = rest.indexOf("\n")) >= 0;) {
      const one = rest.slice(0, end), own = OWN.exec(one);
      rest = (own ? one.slice(0, own.index) : "") + rest.slice(end + 1);
      if (!begun && (own?.[1] === WATCHING || one.startsWith("listening on "))) { begun = true; watching(); }
      if (!own && !watcherNoise(one)) line(one);
    }
  };
}
export const traceFailed = text => / = -1 E[A-Z]+/.test(text);
// Not a failure: the call goes on later, or readlink() asks whether a file is a link.
export const traceLater = text => / = (-1 (EINPROGRESS|EAGAIN|EINTR|EALREADY)|\? ERESTART)|\breadlink(at)?\(.* = -1 EINVAL/.test(text);

// What a shell does all the time, and says nothing about the program
export const traceNoise = text => /^(\[pid +\d+\] )?[\d:.]+ (--- SIGCHLD|wait4\(|<\.\.\. wait4|\+\+\+ exited with 0 )/.test(text);

export const netText = ({ time, from, result, host, port, address }) => `${new Date(time).toTimeString().slice(0, 8)}  ${from.padEnd(16)}  ${result.padEnd(9)}  ${host}${port ? `:${port}` : ""}${address && address !== host ? ` (${address})` : ""}`;

// A line of strace in parts. One that is no complete call stays text.
export function traceCall(line) {
  const [, pid, time, call, args, result, error, seconds] = /^(?:\[pid +(\d+)\] )?(\d+\.\d+) (\w+)\((.*)\) += (\S+)(?: ([A-Z]\w+) \(.*?\)| .*?)?(?: <([\d.]+)>)?$/.exec(line) ?? [];
  const [, waiting, waits, command] = /^# (\d+) waits in (\w*): (.*)$/.exec(line) ?? [];
  if (waiting) return { pid: Number(waiting), waits: waits || undefined, command: command.trim() };
  return call ? { time: new Date(Number(time) * 1000).toISOString(), pid: pid && Number(pid), call, args, result, error, seconds: seconds && Number(seconds) } : { text: line };
}
