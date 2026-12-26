// What a running VM can say about itself, for tinydock inspect, trace and net.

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

function problems({ containers, processes, memory, disk, kernel }) {
  const found = [];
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
  lines.push("", problems.length ? "Look at:\n" + problems.map(text => "  " + text).join("\n") : "Nothing looks wrong.");
  return lines.join("\n");
}
const STATES = { R: "running", S: "waiting", D: "disk", Z: "ended", T: "stopped", t: "traced" };

function findContainer(name) {
  // Docker's own rule for names. It also keeps the name from being more than that in the script.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error(`${name} is not a container's name`);
  return `json=$(wget -qO- -Y off -T 10 http://127.0.0.1:2375/containers/${name}/json 2>/dev/null)
id=$(printf %s "$json" | sed -n 's/^{"Id":"\\([0-9a-f]*\\)".*/\\1/p')
[ -n "$id" ] || { echo "there is no container ${name}" >&2; exit 1; }`;
}

export function traceScript({ container, pid, errors, all, count, seconds, json }) {
  const what = all || count ? "" : "-e trace=%file,%network,%process";
  const options = [count ? "-c" : `${json ? "-ttt" : "-tt"} -T -yy -s 100`, errors && "-Z", what].filter(Boolean).join(" ");
  const find = pid ? `[ -d /proc/${pid} ] || { echo "there is no process ${pid}" >&2; exit 1; }; pids=${pid}` : `${findContainer(container)}
pids=$(grep -ls "$id" /proc/[0-9]*/cgroup | cut -d/ -f3)
[ -n "$pids" ] || { echo "${container} is not running" >&2; exit 1; }`;
  return `${find}
set --; for p in $pids; do
  set -- "$@" -p $p
  echo "# $p waits in $(cat /proc/$p/wchan 2>/dev/null): $(tr '\\0' ' ' </proc/$p/cmdline | cut -c1-100)"
done
exec ${count ? `timeout -s INT ${Number(seconds)} ` : ""}strace -f -q ${options} "$@" 2>&1`;
}

// Prints the containers' addresses, then packets that open or refuse a
// connection, and the answers of DNS servers.
export function netScript(container) {
  return `${container ? findContainer(container) : "id="}
wget -qO- -Y off -T 10 'http://127.0.0.1:2375/containers/json' 2>/dev/null; echo
echo "@$id"
exec tcpdump -i any -n -l -tttt -s 600 '(tcp[tcpflags] & (tcp-syn|tcp-rst) != 0) or (udp and not port 67 and not port 68)' 2>/dev/null`;
}

// Turns those lines into one event for each connection, when it is answered. A
// container's port number stays the same on its way out of the VM, so what is
// seen on several network devices is one connection.
export function netLines() {
  let addresses, only;
  const names = new Map(), asked = new Map(), seen = new Map();
  const of = ip => addresses.get(ip);
  const place = (ip, port) => ({ host: of(ip)?.name ?? names.get(ip) ?? ip, port: Number(port), address: ip });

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
      const key = `${aPort} ${b}:${bPort}`;
      // The relay's own connections to the VM, before Docker sends them on
      if (seen.has(key) || (a === "10.0.2.2" && b.startsWith("10.0.2."))) return;
      seen.set(key, { from: a, answered: false });
      if (seen.size > 5000) seen.delete(seen.keys().next().value);
      return;
    }
    // From the other end: open, or refused before it was
    const one = seen.get(`${bPort} ${a}:${aPort}`);
    if (!one || one.answered || (flags !== "S." && !flags.includes("R"))) return;
    one.answered = true;
    if (only && ![of(one.from)?.id, of(a)?.id].includes(only)) return;
    const from = of(one.from)?.name ?? (one.from === "10.0.2.2" ? "this computer" : one.from.startsWith("10.0.2.") ? "VM" : one.from);
    return { time, from, result: flags === "S." ? "open" : "refused", ...place(a, aPort) };
  };
}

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
