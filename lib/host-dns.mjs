// Pick the DNS server the relay hands to the guest over DHCP. The guest sends
// its queries to that address and the relay forwards them from the host, so
// it must be an IPv4 address the host can reach and the guest can route to
// the relay. Loopback resolvers (systemd-resolved's 127.0.0.53, dnsmasq on
// 127.0.0.1) fail the second test: the guest keeps 127/8 to itself. Their
// upstream servers are used instead when the host lists them.
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";

export const FALLBACK_DNS = "8.8.8.8";
// systemd-resolved writes its upstream servers here; /etc/resolv.conf then
// points at the 127.0.0.53 stub.
const UPSTREAM_FILES = ["/run/systemd/resolve/resolv.conf"];

// dns.getServers() returns "1.2.3.4", "1.2.3.4:5353", "::1" or "[::1]:53".
function usable(entry) {
  const match = /^(\d+\.\d+\.\d+\.\d+)(?::(\d+))?$/.exec(entry);
  if (!match || !net.isIPv4(match[1])) return null;
  if (match[2] && match[2] !== "53") return null;
  const ip = match[1];
  if (ip.startsWith("127.") || ip === "0.0.0.0") return null;
  return ip;
}

function nameserversIn(text) {
  return [...text.matchAll(/^\s*nameserver\s+(\S+)/gm)].map(m => m[1]);
}

export function hostNameserver({ servers = dns.getServers(), readFile = file => fs.readFileSync(file, "utf8") } = {}) {
  const direct = servers.map(usable).find(Boolean);
  if (direct) return { ip: direct, source: "host resolver" };
  for (const file of UPSTREAM_FILES) {
    let text;
    try { text = readFile(file); } catch { continue; }
    const upstream = nameserversIn(text).map(usable).find(Boolean);
    if (upstream) return { ip: upstream, source: file };
  }
  return { ip: FALLBACK_DNS, source: "fallback", found: servers };
}

// resolv.conf allows six search domains; the last search or domain line wins.
const DOMAIN = /^(?=.{1,253}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9_])?)*\.?$/;
export const MAX_SEARCH = 6;

export function parseSearch(text) {
  let list = [];
  for (const m of text.matchAll(/^\s*(search|domain)\s+(.*)$/gm)) list = m[2].trim().split(/\s+/);
  return list.filter(name => name !== "." && DOMAIN.test(name)).slice(0, MAX_SEARCH);
}

// The host's DNS search list. Windows keeps it in the registry, which Node
// cannot read, so there it comes from --dns-search only.
export function hostSearch({ readFile = file => fs.readFileSync(file, "utf8") } = {}) {
  try { return parseSearch(readFile("/etc/resolv.conf")); } catch { return []; }
}

// --resolv-conf FILE: the first nameserver the guest can use, and the search
// list. A file with only loopback or IPv6 servers is an error, not a silent
// fallback, because the user asked for it explicitly.
export function readResolvConf(file, readFile = f => fs.readFileSync(f, "utf8")) {
  let text;
  try { text = readFile(file); } catch (error) { throw new Error(`--resolv-conf: cannot read ${file}: ${error.message}`); }
  const servers = nameserversIn(text);
  const ip = servers.map(usable).find(Boolean);
  if (!ip) {
    throw new Error(`--resolv-conf: ${file} has no IPv4 nameserver the VM can reach` +
      (servers.length ? ` (found ${servers.join(", ")}; loopback and IPv6 servers do not work)` : ""));
  }
  return { file, ip, search: parseSearch(text) };
}

// --dns-search "a.example,b.example" (empty turns the host list off), else
// the --resolv-conf file, else the host.
export function chooseSearch({ flag, conf, detect = hostSearch } = {}) {
  if (flag === undefined && conf) return { list: conf.search, source: conf.file };
  if (flag === undefined) return { list: detect(), source: "host" };
  const list = flag.split(/[,\s]+/).filter(Boolean);
  const bad = list.find(name => !DOMAIN.test(name));
  if (bad) throw new Error(`--dns-search: not a domain name: ${bad}`);
  if (list.length > MAX_SEARCH) throw new Error(`--dns-search: at most ${MAX_SEARCH} domains`);
  return { list, source: "--dns-search" };
}

// The address for DNS_SERVER_IP: --dns, else the --resolv-conf file, else an
// explicit DNS_SERVER_IP from --relay-env or the environment, else the host's
// resolver.
export function chooseNameserver({ flag, conf, relayEnv = {}, env = process.env, detect = hostNameserver } = {}) {
  if (flag) {
    if (!net.isIPv4(flag)) throw new Error(`--dns needs an IPv4 address, got ${flag}`);
    return { ip: flag, source: "--dns" };
  }
  if (conf) return { ip: conf.ip, source: conf.file };
  if (relayEnv.DNS_SERVER_IP) return { ip: relayEnv.DNS_SERVER_IP, source: "--relay-env" };
  if (env.DNS_SERVER_IP) return { ip: env.DNS_SERVER_IP, source: "DNS_SERVER_IP" };
  return detect();
}
