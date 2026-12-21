import { dockerClient } from "../docker-proxy.mjs";
import { PullProgress } from "./pull-progress.mjs";

export async function listImages(port) {
  const { status, json } = await dockerClient(port)("GET", "/images/json", null, AbortSignal.timeout(8000));
  if (status !== 200 || !Array.isArray(json)) throw new Error("Cannot list local images.");
  return json.flatMap(image => {
    const tags = (image.RepoTags || []).filter(t => t !== "<none>:<none>");
    return (tags.length ? tags : [null]).map(tag => ({
      id: image.Id, tag, size: image.Size, created: image.Created,
    }));
  });
}

// Use the launcher's proxy so pulls respect the same fast-pull settings as the CLI.
async function pull(proxy, reference, progress) {
  if (typeof reference !== "string" || reference.length > 512 ||
      !/^[a-z0-9][a-z0-9._-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)*(?::[\w][\w.-]{0,127})?$/.test(reference)) {
    throw new Error("Enter a repository with an optional tag, such as nginx:alpine.");
  }
  const colon = reference.lastIndexOf(":");
  const tagged = colon > reference.lastIndexOf("/");
  const fromImage = tagged ? reference.slice(0, colon) : reference;
  const tag = tagged ? reference.slice(colon + 1) : "latest";
  const { address, port } = proxy.address();
  const host = address === "0.0.0.0" ? "127.0.0.1" : address === "::" ? "::1" : address;
  const url = new URL(`http://${host.includes(":") ? "[" + host + "]" : host}:${port}/images/create`);
  url.search = new URLSearchParams({ fromImage, tag });
  const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(1800000) });
  if (!response.ok) throw new Error((await response.json()).message || "Image pull failed.");
  // Docker reports failures inside the stream even after a successful HTTP status.
  // Keep every layer's state and report the overall summary: at once on a
  // phase change, otherwise at most every 250 ms.
  const state = new PullProgress();
  let buffer = "", last = 0;
  function consume(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.error || event.errorDetail || event.message) throw new Error(event.errorDetail?.message || event.error || event.message);
    const changed = state.update(event);
    if (changed || Date.now() - last > 250) {
      const summary = state.summary();
      progress(summary.text, summary);
      last = Date.now();
    }
  }
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop();
    for (const line of lines) consume(line);
  }
  consume(buffer);
  return `Pulled ${fromImage}:${tag}`;
}

// KEY=value per line. Blank lines and # comments are skipped. The value
// is taken literally, including spaces and further = signs.
export function parseEnv(text) {
  if (typeof text !== "string" || text.length > 64 * 1024) throw new Error("Invalid environment.");
  const env = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = eq < 0 ? line : line.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Environment line ${i + 1}: use NAME=value, such as POSTGRES_PASSWORD=secret.`);
    }
    if (eq < 0) throw new Error(`Environment line ${i + 1}: ${key} needs a value, such as ${key}=value.`);
    env.push(`${key}=${line.slice(eq + 1)}`);
  }
  if (env.length > 200) throw new Error("At most 200 environment variables.");
  return env;
}

function runOptions({ name = "", ports = "", command = "", env = "" }) {
  if (typeof name !== "string" || (name && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name))) {
    throw new Error("Invalid container name.");
  }
  if (typeof ports !== "string" || typeof command !== "string") throw new Error("Invalid run settings.");
  const Env = parseEnv(env);
  const ExposedPorts = {}, PortBindings = {};
  for (const mapping of ports.split(",").map(s => s.trim()).filter(Boolean)) {
    const match = /^(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/.exec(mapping);
    if (!match || ![match[1], match[2]].every(p => +p > 0 && +p <= 65535)) {
      throw new Error("Use host:container ports between 1 and 65535, such as 8888:80.");
    }
    const key = `${+match[2]}/${match[3] || "tcp"}`;
    ExposedPorts[key] = {};
    (PortBindings[key] ??= []).push({ HostPort: String(+match[1]) });
  }
  const body = { ExposedPorts, HostConfig: { PortBindings } };
  if (Env.length) body.Env = Env;
  if (command) body.Cmd = command.trim().split(/\s+/);
  return body;
}

export async function imageAction(port, proxy, message, progress) {
  const { action, reference, id, name } = message;
  if (action === "pull") return pull(proxy, reference, progress);
  if (!["remove", "run"].includes(action)) throw new Error("Unknown image action.");
  const image = (await listImages(port)).find(i => i.id === id && (i.tag || i.id) === reference);
  if (!image) throw new Error("The image changed. Refresh the list and try again.");
  const docker = dockerClient(port);
  async function request(method, path, body) {
    const { status, json } = await docker(method, path, body, AbortSignal.timeout(60000));
    if (status < 200 || status >= 300) throw new Error(json?.message || `Docker returned ${status}`);
    return json;
  }
  if (action === "remove") {
    await request("DELETE", `/images/${encodeURIComponent(reference)}?force=false&noprune=true`);
    return `Removed ${reference}`;
  }
  const options = runOptions(message);
  const query = name ? "?name=" + encodeURIComponent(name) : "";
  const { Id } = await request("POST", "/containers/create" + query, { Image: reference, ...options });
  if (!/^[a-f0-9]{64}$/.test(Id)) throw new Error("Missing container ID.");
  try {
    await request("POST", `/containers/${Id}/start`);
  } catch (error) {
    throw new Error(`Created ${Id.slice(0, 12)}. Start failed. ${error.message}`);
  }
  return { text: `Started ${name || Id.slice(0, 12)} from ${reference}`, container: Id };
}

// Values of variables whose names look like credentials stay hidden.
const secret = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE/i;

export async function inspectImage(port, id) {
  if (typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Invalid image ID.");
  const docker = dockerClient(port);
  const get = async path => {
    const { status, json } = await docker("GET", path, undefined, AbortSignal.timeout(10000));
    if (status === 404) throw new Error("The image no longer exists. Refresh the list.");
    if (status !== 200) throw new Error(json?.message || `Docker returned ${status}`);
    return json;
  };
  const [image, history, users] = await Promise.all([
    get(`/images/${id}/json`),
    get(`/images/${id}/history`),
    get(`/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ ancestor: [id] }))}`),
  ]);
  const c = image.Config || {};
  return {
    id: image.Id, tags: image.RepoTags || [], digests: image.RepoDigests || [],
    platform: [image.Os, image.Architecture, image.Variant].filter(Boolean).join("/"),
    created: image.Created, size: image.Size,
    entrypoint: c.Entrypoint || null, cmd: c.Cmd || null, workdir: c.WorkingDir || "", user: c.User || "",
    ports: Object.keys(c.ExposedPorts || {}),
    env: (c.Env || []).map(e => {
      const eq = e.indexOf("=");
      const key = eq < 0 ? e : e.slice(0, eq);
      return { key, value: secret.test(key) ? null : e.slice(eq + 1) };
    }),
    volumes: Object.keys(c.Volumes || {}),
    labels: Object.entries(c.Labels || {}).slice(0, 50),
    layers: history.filter(h => h.Size > 0 || !/^\/bin\/sh -c #\(nop\)/.test(h.CreatedBy || ""))
      .slice(0, 100).map(h => ({ size: h.Size, by: (h.CreatedBy || "").replace(/^\/bin\/sh -c (#\(nop\) )?/, "").slice(0, 300) })),
    containers: users.map(u => ({ id: u.Id, name: u.Names?.[0]?.replace(/^\//, "") || u.Id.slice(0, 12), state: u.State })),
  };
}
