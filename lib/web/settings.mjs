// Container settings as the Run form shows them, and back. Docker cannot
// change most settings of an existing container, so the form starts a new one.

// NAME=value per line. Blank lines and # comments are skipped. The value
// is taken literally, including spaces and further = signs.
export function parseEnv(text) {
  if (typeof text !== "string" || text.length > 64 * 1024) throw new Error("Invalid environment.");
  const env = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = eq < 0 ? line : line.slice(0, eq);
    // Elasticsearch and others use names such as discovery.type.
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw new Error(`Environment line ${i + 1}: use NAME=value, such as POSTGRES_PASSWORD=secret.`);
    }
    if (eq < 0) throw new Error(`Environment line ${i + 1}: ${key} needs a value, such as ${key}=value.`);
    env.push(`${key}=${line.slice(eq + 1)}`);
  }
  if (env.length > 200) throw new Error("At most 200 environment variables.");
  return env;
}

// [address:][host port:]container port[/protocol], separated by commas.
// Without a host port, Docker picks one.
export function parsePorts(text) {
  if (typeof text !== "string" || text.length > 4096) throw new Error("Invalid ports.");
  const PortBindings = {};
  for (const mapping of text.split(",").map(s => s.trim()).filter(Boolean)) {
    const match = /^(?:(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:.]+\]):)?(?:(\d{1,5}(?:-\d{1,5})?)?:)?(\d{1,5})(?:\/(tcp|udp|sctp))?$/.exec(mapping);
    if (!match || ![...(match[2]?.split("-") ?? []), match[3]].every(p => +p > 0 && +p <= 65535)) {
      throw new Error(`Port ${mapping}: use host:container ports between 1 and 65535, such as 8888:80.`);
    }
    const [, address, host, container, protocol = "tcp"] = match;
    const binding = { HostPort: host ? host.split("-").map(Number).join("-") : "" };
    if (address) binding.HostIp = address.replace(/^\[|\]$/g, "");
    (PortBindings[`${+container}/${protocol}`] ??= []).push(binding);
  }
  return PortBindings;
}
export function formatPorts(bindings) {
  return Object.entries(bindings ?? {}).flatMap(([key, list]) => (list?.length ? list : [{}]).map(({ HostIp, HostPort }) => {
    const [port, protocol] = key.split("/");
    const address = HostIp && HostIp !== "0.0.0.0" ? (HostIp.includes(":") ? `[${HostIp}]:` : HostIp + ":") : "";
    return address + (HostPort ? HostPort + ":" : address && ":") + port + (protocol && protocol !== "tcp" ? "/" + protocol : "");
  })).join(", ");
}

// Move host ports for which taken(port, protocol) is true to the next free
// port, for example 5432 to 5433 and 80 to 8080. Ranges stay as they are.
export async function freePorts(bindings, taken) {
  const result = {}, moved = [], chosen = new Set();
  for (const [key, list] of Object.entries(bindings ?? {})) {
    const protocol = key.split("/")[1] || "tcp";
    result[key] = [];
    for (const binding of list ?? []) {
      const from = Number(binding.HostPort);
      let port = from;
      if (port) {
        for (let tries = 0; tries < 200 && (chosen.has(`${port}/${protocol}`) || await taken(port, protocol)); tries++) {
          port = port < 1024 ? 8000 + port : port < 65535 ? port + 1 : 1024;
        }
        chosen.add(`${port}/${protocol}`);
        if (port !== from) moved.push({ from, to: port });
      }
      result[key].push(port ? { ...binding, HostPort: String(port) } : binding);
    }
  }
  return { bindings: result, moved };
}

// Words separated by spaces, with shell-style quotes and backslashes but no
// variables or globs: sh -c 'echo hello; sleep 60'
export function parseCommand(text) {
  if (typeof text !== "string" || text.length > 64 * 1024) throw new Error("Invalid command.");
  const words = [];
  let word = null, quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && /["\\$`]/.test(text[i + 1] ?? "")) word += text[++i];
      else word += c;
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word ??= "";
      if (c === "'" || c === '"') quote = c;
      else if (c === "\\" && i + 1 < text.length) word += text[++i];
      else word += c;
    }
  }
  if (quote) throw new Error(`Command: missing closing ${quote}.`);
  if (word !== null) words.push(word);
  return words;
}
export function formatCommand(words) {
  return (words ?? []).map(w => /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`).join(" ");
}

export const capabilities = new Set(`ALL AUDIT_CONTROL AUDIT_READ AUDIT_WRITE BLOCK_SUSPEND BPF
CHECKPOINT_RESTORE CHOWN DAC_OVERRIDE DAC_READ_SEARCH FOWNER FSETID IPC_LOCK IPC_OWNER KILL LEASE
LINUX_IMMUTABLE MAC_ADMIN MAC_OVERRIDE MKNOD NET_ADMIN NET_BIND_SERVICE NET_BROADCAST NET_RAW PERFMON
SETFCAP SETGID SETPCAP SETUID SYSLOG SYS_ADMIN SYS_BOOT SYS_CHROOT SYS_MODULE SYS_NICE SYS_PACCT
SYS_PTRACE SYS_RAWIO SYS_RESOURCE SYS_TIME SYS_TTY_CONFIG WAKE_ALARM`.split(/\s+/));
export function parseCapabilities(text) {
  if (typeof text !== "string" || text.length > 4096) throw new Error("Invalid capabilities.");
  const names = text.split(/[\s,]+/).filter(Boolean).map(n => n.toUpperCase().replace(/^CAP_/, ""));
  const unknown = names.find(n => !capabilities.has(n));
  if (unknown) throw new Error(`Unknown capability ${unknown}. Use names such as IPC_LOCK or NET_ADMIN.`);
  return [...new Set(names)];
}

function parseForm({ name = "", ports = "", command = "", env = "", privileged = false, capAdd = "", capDrop = "" }) {
  if (typeof name !== "string" || (name && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name))) {
    throw new Error("Container name: use at least two letters, digits, _ . or -, starting with a letter or digit.");
  }
  if (typeof privileged !== "boolean") throw new Error("Invalid run settings.");
  return { PortBindings: parsePorts(ports), Env: parseEnv(env), Cmd: parseCommand(command), privileged,
    // A privileged container has every capability already.
    CapAdd: privileged ? [] : parseCapabilities(capAdd), CapDrop: privileged ? [] : parseCapabilities(capDrop) };
}
const exposed = bindings => Object.fromEntries(Object.keys(bindings).map(p => [p, {}]));

// The create request for a container started from an image.
export function runBody(message) {
  const form = parseForm(message);
  const HostConfig = { PortBindings: form.PortBindings };
  if (form.privileged) HostConfig.Privileged = true;
  if (form.CapAdd.length) HostConfig.CapAdd = form.CapAdd;
  if (form.CapDrop.length) HostConfig.CapDrop = form.CapDrop;
  const body = { ExposedPorts: exposed(form.PortBindings), HostConfig };
  if (form.Env.length) body.Env = form.Env;
  if (form.Cmd.length) body.Cmd = form.Cmd;
  return body;
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// Docker merges the image's variables into the container's.
function ownEnv(container, image) {
  const inherited = new Set(image?.Config?.Env ?? []);
  return (container.Config.Env ?? []).filter(e => !inherited.has(e));
}
// Some variables cannot be a line in the form, such as values with newlines.
function editable(entry) {
  try { return same(parseEnv(entry), [entry]); } catch { return false; }
}
// What the form shows for an existing container.
export function readSettings(container, image) {
  const { Config, HostConfig, State } = container;
  const env = ownEnv(container, image);
  const kept = [];
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const shared = (HostConfig.Binds?.length ?? 0) + (HostConfig.Mounts?.filter(m => m.Type === "bind" || m.Source).length ?? 0);
  if (shared) kept.push(`${plural(shared, "volume")} shared with the original`);
  const network = HostConfig.NetworkMode;
  if (network && !["default", "bridge"].includes(network)) kept.push(`network ${network.replace(/^container:([a-f0-9]{12})[a-f0-9]*$/, "container:$1")}`);
  const restart = HostConfig.RestartPolicy?.Name;
  if (restart && restart !== "no") kept.push(`restart policy ${restart}`);
  if (HostConfig.Memory) kept.push(`memory limit ${Math.round(HostConfig.Memory / 1048576)} MiB`);
  const hidden = env.filter(e => !editable(e)).length;
  if (hidden) kept.push(plural(hidden, "multi-line variable"));
  return {
    name: container.Name.replace(/^\//, ""), image: Config.Image, running: !!State?.Running,
    ports: formatPorts(HostConfig.PortBindings), env: env.filter(editable).join("\n"),
    command: same(Config.Cmd, image?.Config?.Cmd) ? "" : formatCommand(Config.Cmd),
    privileged: !!HostConfig.Privileged, capAdd: (HostConfig.CapAdd ?? []).map(c => c.replace(/^CAP_/, "")).join(", "),
    capDrop: (HostConfig.CapDrop ?? []).map(c => c.replace(/^CAP_/, "")).join(", "),
    kept,
    exposed: Object.keys(image?.Config?.ExposedPorts ?? {}),
  };
}

// The create request for a container based on an existing one. Settings the
// form does not show are carried over. Named volumes and folders are shared
// with the original; Docker creates new unnamed volumes.
export function copyBody(container, image, message) {
  const form = parseForm(message), old = container.Config, base = image?.Config ?? {};
  const body = {};
  // Leave out what came from the image, so a newer image brings its own.
  for (const [key, value] of Object.entries(old)) {
    if (!["Env", "Cmd", "ExposedPorts", "Labels", "Hostname"].includes(key) && !same(value, base[key])) body[key] = value;
  }
  body.Image = old.Image;
  body.Env = [...form.Env, ...ownEnv(container, image).filter(e => !editable(e))];
  if (form.Cmd.length) body.Cmd = form.Cmd;
  // Docker ignores the image's command once an entrypoint is given.
  else if (body.Entrypoint && base.Cmd) body.Cmd = base.Cmd;
  body.Labels = Object.fromEntries(Object.entries(old.Labels ?? {}).filter(([key, value]) => base.Labels?.[key] !== value &&
    // A copy is not part of the Compose project or test run of the original.
    !/^(com\.docker\.compose|org\.testcontainers)\b/.test(key)));
  // The default host name is the old container's ID.
  if (old.Hostname && !container.Id.startsWith(old.Hostname)) body.Hostname = old.Hostname;

  const HostConfig = { ...container.HostConfig, PortBindings: form.PortBindings, Privileged: form.privileged,
    CapAdd: form.CapAdd, CapDrop: form.CapDrop };
  delete HostConfig.ContainerIDFile;
  // Docker filled these in from the old privileged setting.
  const unmasked = !container.HostConfig.Privileged && same(container.HostConfig.MaskedPaths, []);
  if (!unmasked) {
    delete HostConfig.MaskedPaths;
    delete HostConfig.ReadonlyPaths;
  }
  body.HostConfig = HostConfig;

  const previous = container.HostConfig.PortBindings ?? {};
  body.ExposedPorts = exposed(form.PortBindings);
  for (const port of Object.keys(old.ExposedPorts ?? {})) {
    if (!(port in previous) && !(port in (base.ExposedPorts ?? {}))) body.ExposedPorts[port] = {};
  }
  const mode = HostConfig.NetworkMode ?? "default";
  if (/^(container:|host$|none$)/.test(mode)) {
    if (mode.startsWith("container:")) {
      delete body.Hostname;
      delete body.Domainname;
      delete body.ExposedPorts;
    }
  } else {
    const endpoints = {};
    for (const [name, net] of Object.entries(container.NetworkSettings?.Networks ?? {})) {
      if (name === "bridge") continue;
      const Aliases = (net.Aliases ?? []).filter(a => !container.Id.startsWith(a));
      endpoints[name] = { ...(Aliases.length && { Aliases }), ...(net.Links && { Links: net.Links }),
        ...(net.DriverOpts && { DriverOpts: net.DriverOpts }) };
    }
    if (Object.keys(endpoints).length) body.NetworkingConfig = { EndpointsConfig: endpoints };
  }
  return body;
}
