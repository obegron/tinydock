// What has changed in a VM since its checkpoint, for tinydock diff. Both sides are
// read by one script, as text: what was there at the checkpoint is kept outside the VM.
import { gunzipSync } from "node:zlib";

const PARTS = ["packages", "files", "firewall", "settings", "mounts", "ports", "docker", "processes", "time"];
// Files are those of the system. Docker's own are in docker, and /run, /proc and so on are no files to keep.
// ls reads them all in one process, which takes a third of the time of find with stat.
const SCRIPT = `{
echo '@@time'; date +%s; echo $$
echo '@@processes'; ps -o pid,ppid,user,args
echo '@@packages'; cat /lib/apk/db/installed
echo '@@firewall'; iptables-save; echo '@6'; ip6tables-save
echo '@@settings'; ( cd /proc/sys; grep -s '' vm/* kernel/* fs/* net/core/* net/ipv4/* net/ipv4/conf/all/* net/ipv6/conf/all/* ); hostname | sed 's/^/hostname:/'
echo '@@mounts'; cat /proc/mounts
echo '@@ports'; netstat -lntup
echo '@@docker'
if [ -S /var/run/docker.sock ] && command -v docker >/dev/null; then
  for what in 'containers/json?all=1' images/json volumes networks; do wget -T 5 -qO- "http://127.0.0.1:2375/$what" || echo null; echo; done
fi
echo '@@files'
set -- /tmp /var/tmp
for d in /* /.[!.]* /var/* /var/lib/*; do
  case $d in /proc|/sys|/dev|/run|/mnt|/tmp|/var|/var/lib|/var/tmp|/var/run|/var/lock|/var/lib/docker|/var/lib/containerd|/.td|/.fscmd|/.dockerenv) ;; *) [ ! -e "$d" ] && [ ! -L "$d" ] || set -- "$@" "$d" ;; esac
done
timeout 20 ls -lnARc --full-time "$@" && echo '@@end'
} 2>/dev/null | gzip -1 | base64`;

export async function readState(vm) {
  const { rc, output } = await vm.run(SCRIPT);
  if (rc !== 0) throw new Error(`cannot read the state of the VM: ${output.trim().slice(0, 300)}`);
  return parseState(gunzipSync(Buffer.from(output, "base64")).toString("utf8"));
}

const LS = /^([a-zA-Z-])(\S{9})\S*\s+\d+\s+(\d+)\s+(\d+)\s+(\d+|\d+,\s*\d+) (\S+ \S+ \S+) (.*)$/;
export function parseState(text) {
  const parts = Object.fromEntries(PARTS.map(part => [part, []]));
  let into, complete = false;
  for (const line of text.split("\n")) {
    if (line === "@@end") complete = true;
    else if (line.startsWith("@@") && parts[line.slice(2)]) into = parts[line.slice(2)];
    else into?.push(line);
  }
  return { packages: packages(parts.packages), files: complete ? files(parts.files) : undefined, firewall: firewall(parts.firewall),
    settings: settings(parts.settings), mounts: mounts(parts.mounts), ports: ports(parts.ports), docker: docker(parts.docker),
    processes: processes(parts.processes, parts.time[1]), time: Number(parts.time[0]) };
}

function files(lines) {
  const found = new Map();
  let dir = "";
  for (const line of lines) {
    const match = LS.exec(line);
    if (!match) { if (line.startsWith("/") && line.endsWith(":")) dir = line.slice(0, -1); continue; }
    const [, type, mode, uid, gid, size, changed, name] = match;
    const [own, target] = type === "l" ? name.split(" -> ") : [name];
    // Changes in a folder are told by what is in it.
    found.set(own.startsWith("/") ? own : `${dir}/${own}`, { type, mode, owner: `${uid}:${gid}`, ...(type !== "d" && { size, changed, target }) });
  }
  return found;
}

function packages(lines) {
  const found = new Map();
  let one, dir = "";
  for (const line of lines) {
    const value = line.slice(2);
    if (line.startsWith("P:")) found.set(value, one = { files: [] });
    else if (line.startsWith("V:")) one.version = value;
    else if (line.startsWith("F:")) one.files.push(`/${dir = value}`);
    else if (line.startsWith("R:")) one.files.push(`/${dir}${dir && "/"}${value}`);
  }
  return found;
}

function firewall(lines) {
  const found = [];
  let table = "", family = "";
  for (const line of lines) {
    if (line === "@6") family = "ipv6 ";
    else if (line.startsWith("*")) table = line.slice(1);
    // Docker's rules for its containers and networks follow from these.
    else if (/^-A /.test(line) && !/^-A DOCKER(?!-USER)|\b(docker\d+|br-[0-9a-f]{12}|DOCKER[\w-]*)\b/.test(line)) found.push(`${family}${table} ${line}`);
    else if (/^:\w+ DROP/.test(line)) found.push(`${family}${table} ${line.slice(1).split(" ").slice(0, 2).join(" policy ")}`);
  }
  return found;
}

const RESTLESS = /^(kernel\/(random\/|ns_last_pid|pty\/nr|perf_|sched_domain)|fs\/(dentry-state|inode-|file-nr|aio-nr|quota\/)|net\/ipv4\/(conf|neigh|route|vs)\/(?!all\/|default\/)|vm\/stat_refresh|net\/ipv4\/tcp_max_tw_buckets|net\/ipv4\/ip_local_port_range)/;
function settings(lines) {
  const found = new Map();
  for (const line of lines) {
    const at = line.indexOf(":"), name = line.slice(0, at);
    if (at > 0 && !RESTLESS.test(name)) found.set(name.replaceAll("/", "."), [found.get(name.replaceAll("/", ".")), line.slice(at + 1).replaceAll("\t", " ")].filter(Boolean).join(" "));
  }
  return found;
}

// Without the kernel's own, those of containers, and what reads this list
function processes(lines, reader) {
  const all = lines.map(line => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, parent, user, args]) => ({ pid, parent, user, args }));
  const known = new Map(all.map(one => [one.pid, one]));
  const hidden = one => {
    for (let at = one, i = 0; at && i < 100; at = known.get(at.parent), i++) if (at.pid === reader || /^\S*(containerd-shim|docker-proxy)/.test(at.args)) return true;
    // timeout leaves a watcher behind that ends by itself.
    return one.args.startsWith("[") || one.args.startsWith("timeout 20 ls -lnARc ");
  };
  return all.filter(one => !hidden(one)).map(({ user, args }) => `${args.slice(0, 200)}  (${user})`);
}

const mounts = lines => lines.map(line => line.split(" ")).filter(([, at]) => at && !/^\/(var\/lib\/(docker|containerd)|run\/(docker|containerd|tinydock-layers|netns))\//.test(at)).map(([from, at, type]) => `${at}  ${type} of ${from}`);

function ports(lines) {
  const found = [];
  for (const line of lines) {
    const match = /^(tcp|udp)6?\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+(?:LISTEN\s+)?(?:\d+\/(.*))?/.exec(line);
    // A port that was only lent to a client that asks has no program for long.
    if (match) found.push(`${match[1]} ${match[2].replace(/^(::|0\.0\.0\.0)$/, "*")}:${match[3]}${match[4] ? `  ${match[4].trim().replace(/:$/, "")}` : ""}`);
  }
  return [...new Set(found)];
}

function docker(lines) {
  const [containers, images, volumes, networks] = lines.filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } });
  const found = new Map();
  for (const { Id, Names, Image, State } of containers ?? []) found.set(`container ${(Names?.[0] ?? Id.slice(0, 12)).replace(/^\//, "")}`, { id: Id, text: `${Image}, ${State}` });
  for (const { Id, RepoTags } of images ?? []) {
    for (const tag of RepoTags?.length ? RepoTags : [Id.slice(7, 19)]) found.set(`image ${tag}`, { id: Id, text: Id.slice(7, 19) });
  }
  for (const { Name, CreatedAt } of volumes?.Volumes ?? []) found.set(`volume ${Name}`, { id: CreatedAt, text: "" });
  for (const { Name, Id, Driver } of networks ?? []) found.set(`network ${Name}`, { id: Id, text: Driver });
  return found;
}

// What deserves a look: a program that runs as its owner for everybody, or a place that all can write to
const RISK = ({ type, mode }) => type === "l" || !mode ? undefined : [mode[2] === "s" && "setuid", mode[5] === "s" && type !== "d" && "setgid", mode[7] === "w" && !/t/i.test(mode[8]) && "anyone can write"].filter(Boolean).join(", ") || undefined;

// A list of { kind, change: "added" | "removed" | "changed", name, detail, before, after }
export function compareStates(before, after) {
  const changes = [], add = (kind, change, name, more) => changes.push({ kind, change, name, ...more });
  const maps = (kind, was, now, differ) => {
    for (const [name, value] of now) {
      const old = was.get(name);
      if (old === undefined) add(kind, "added", name, differ(undefined, value));
      else { const more = differ(old, value); if (more) add(kind, "changed", name, more); }
    }
    for (const [name, value] of was) if (!now.has(name)) add(kind, "removed", name, differ(value, undefined));
  };
  const lists = (kind, was, now) => {
    const rest = [...was];
    for (const one of now) { const at = rest.indexOf(one); if (at < 0) add(kind, "added", one); else rest.splice(at, 1); }
    for (const one of rest) add(kind, "removed", one);
  };

  maps("package", before.packages, after.packages, (was, now) => was && now ? was.version !== now.version && { before: was.version, after: now.version } : { detail: (now ?? was).version });
  const packaged = new Set(["/lib/apk/db/installed", "/lib/apk/db/scripts.tar", "/lib/apk/db/scripts.tar.gz", "/lib/apk/db/triggers", "/lib/apk/db/lock", "/var/log/docker.log", "/var/log/containerd.log"]);
  const database = new Set(packaged);
  for (const { name } of [...changes]) for (const state of [before, after]) for (const file of state.packages.get(name)?.files ?? []) packaged.add(file);
  let ofPackages = 0;
  const incomplete = !before.files || !after.files;
  if (!incomplete) {
    const of = changes.length;
    maps("file", before.files, after.files, (was, now) => {
      if (!was || !now) return { type: { d: "folder", l: "link" }[(now ?? was).type] ?? "file", ...(now ?? was).size && { detail: `${(now ?? was).size} bytes` }, ...(now && RISK(now) && { risk: RISK(now) }) };
      const why = [was.type !== now.type && "type", was.target !== now.target && `link to ${now.target}`, was.mode !== now.mode && `mode ${was.mode} to ${now.mode}`, was.owner !== now.owner && `owner ${was.owner} to ${now.owner}`,
        was.size !== now.size && now.type !== "l" && `${was.size} to ${now.size} bytes`].filter(Boolean);
      if (!why.length && was.changed !== now.changed) why.push("same size");
      return why.length ? { detail: why.join(", "), ...(RISK(now) && RISK(now) !== RISK(was) && { risk: RISK(now) }), ...(was.changed !== now.changed && (was.size !== now.size || why[0] === "same size") && now.type === "-" && { content: true }) } : undefined;
    });
    const found = changes.splice(of), whole = new Map(found.filter(({ type }) => type === "folder").map(({ name, change }) => [name, change]));
    const inside = new Map();
    for (const one of found.sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (packaged.has(one.name)) { if (!database.has(one.name)) ofPackages++; continue; }
      // A folder that is new or gone stands for what is in it, unless a package brought it.
      let top;
      for (let at = one.name.indexOf("/", 1); at > 0 && !top; at = one.name.indexOf("/", at + 1)) {
        const dir = one.name.slice(0, at);
        if (whole.get(dir) === one.change && !packaged.has(dir)) top = dir;
      }
      if (top) { if (one.type !== "folder") inside.get(top)?.push(one.name); if (!one.risk) continue; }
      else if (one.type === "folder") inside.set(one.name, one.files = []);
      changes.push(one);
    }
  }
  lists("firewall", before.firewall, after.firewall);
  maps("setting", before.settings, after.settings, (was, now) => was !== now && { before: was, after: now });
  lists("mount", before.mounts, after.mounts);
  lists("port", before.ports, after.ports);
  lists("process", before.processes, after.processes);
  maps("docker", before.docker, after.docker, (was, now) => was && now ? (was.id !== now.id ? { detail: `another one: ${now.text}` } : was.text !== now.text && { before: was.text, after: now.text }) : { detail: (now ?? was).text });
  return { changes, ofPackages, incomplete };
}

const TITLES = { docker: "Docker", package: "Packages", file: "Files", firewall: "Firewall (iptables)", setting: "Kernel settings", mount: "Mounts", port: "Listening ports", process: "Processes, without those of containers" };
const SIGN = { added: "+", removed: "-", changed: "~" };
export function diffText({ changes, ofPackages, incomplete }, { all = false, most = 40 } = {}) {
  const lines = [];
  for (const [kind, title] of Object.entries(TITLES)) {
    const these = changes.filter(one => one.kind === kind);
    if (!these.length && !(kind === "file" && (ofPackages || incomplete))) continue;
    lines.push(...(lines.length ? [""] : []), title);
    for (const { change, name, detail, before, after, files, risk, dated } of all ? these : these.slice(0, most)) {
      const more = files ? files.length ? `${files.length} ${files.length === 1 ? "file" : "files"}` : "empty" : detail ?? (before !== undefined ? `${before} -> ${after ?? "gone"}` : after);
      const notes = [more, risk && `! ${risk}`, dated && `! its date says ${dated}`].filter(Boolean).join("  ");
      lines.push(`  ${SIGN[change]} ${name}${files ? "/" : ""}${notes ? `  ${notes}` : ""}`.replace(/[\0-\x1f\x7f-\x9f]/g, "?"));
      if (all && files) for (const file of files) lines.push(`      ${file}`.replace(/[\0-\x1f\x7f-\x9f]/g, "?"));
    }
    if (!all && these.length > most) lines.push(`  and ${these.length - most} more, see --all`);
    if (kind === "file" && ofPackages) lines.push(`  and ${ofPackages} of the packages above`);
    if (kind === "file" && incomplete) lines.push("  too many to compare");
  }
  return lines.join("\n");
}

// Files whose content has changed, but whose date says that this was before.
export async function addDates(vm, before, found) {
  const files = found.changes.filter(({ content }) => content).slice(0, 500);
  if (!files.length || !before.time) return found;
  const quote = name => `'${name.replaceAll("'", "'\\''")}'`;
  const { output } = await vm.run(`stat -c '%Y %n' ${files.map(({ name }) => quote(name)).join(" ")} 2>/dev/null; true`);
  const dates = new Map(output.split("\n").map(line => [line.slice(line.indexOf(" ") + 1), Number(line.slice(0, line.indexOf(" ")))]));
  for (const one of files) { const date = dates.get(one.name); if (date && date < before.time - 1) one.dated = new Date(date * 1000).toISOString().slice(0, 16).replace("T", " "); }
  return found;
}
