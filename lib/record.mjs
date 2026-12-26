// Turns answers of real hosts into a file for --mock, for tinydock record. What programs
// sent is not kept, but used to find their secrets in the addresses and answers.
import path from "node:path";
import { brotliDecompressSync, unzipSync } from "node:zlib";

const NAMED = /(^|[^a-z])(pass(word|wd|phrase)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|key|auth|authorization|credentials?|sig|signature|session([-_]?id)?|sid|jwt|code|otp|pin)($|[^a-z])/i;
const isSecretName = name => NAMED.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
// Fields that only say something about a secret, or that have such a name for something else
const HARMLESS = /^(token_type|keys?|code|pin|key_id|sig|(.*[-_])?signature)$/i;
const LOOKS = [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, /\b(gh[pousr]_|github_pat_|glpat-|npm_|sk-|sk_(live|test)_|rk_(live|test)_|xox[abeoprs]-|AIza|SG\.|hf_|dop_v1_|shp(at|ss)_)[\w.-]{12,}/g, /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, /(?<=:\/\/[^\s/:@"]*:)[^\s/@"]+(?=@)/g];
const GONE = "removed-by-tinydock";
// Not for a later answer, or only about this one connection
const NOISE = /^(date|age|expires|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|content-length|content-encoding|strict-transport-security|alt-svc|report-to|reporting-endpoints|nel|server-timing|via|cf-.*|x-request-id|x-amzn-.*|x-amz-.*id.*|x-served-by|x-cache.*|x-timer|x-fastly.*|x-github-request-id|content-security-policy.*|expect-ct)$/i;

// Values that a program sent as proof of who it is
function secretsOf(raw) {
  const found = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase(), value = raw[i + 1];
    if (name === "cookie") found.push(...value.split(";").map(one => one.slice(one.indexOf("=") + 1).trim()));
    else if (/authorization$/.test(name)) {
      const [scheme, ...rest] = value.split(" "), proof = rest.join(" ") || scheme;
      found.push(proof);
      if (/^basic$/i.test(scheme)) found.push(...Buffer.from(proof, "base64").toString().split(":"));
    } else if (isSecretName(name)) found.push(value);
  }
  return found.filter(value => value.length >= 6);
}

// Long and mixed, as nobody would call a page
const looksRandom = text => text.length >= 24 && /\d/.test(text) && /[a-z]/i.test(text) && !/^[0-9a-f-]+$/i.test(text) && !/[-_.][a-z]{3,}[-_.]/i.test(text);

// answers: as relay-sink.cjs tells them. files: names for content that is no text, in folder.
export function mockFile(answers, { folder = "answers" } = {}) {
  const secrets = new Set(), files = new Map(), skipped = [], entries = new Map();
  let removed = 0;
  const later = [];
  for (const one of answers) {
    for (const value of secretsOf(one.sent ?? [])) secrets.add(value);
    const query = one.path.indexOf("?");
    if (query >= 0) for (const [name, value] of new URLSearchParams(one.path.slice(query + 1))) if (isSecretName(name) && value.length >= 6) secrets.add(value);
  }
  const known = [...secrets].flatMap(value => [value, encodeURIComponent(value)]).filter((value, i, all) => all.indexOf(value) === i).sort((a, b) => b.length - a.length);
  const clean = (text, by = GONE) => {
    for (const value of known) { const parts = text.split(value); removed += parts.length - 1; text = parts.join(by); }
    for (const look of LOOKS) text = text.replace(look, () => { removed++; return by; });
    return text;
  };
  const cleanJson = value => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(cleanJson);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, one]) => {
      if (["string", "number"].includes(typeof one) && one !== "" && isSecretName(name) && !HARMLESS.test(name)) { removed++; return [name, typeof one === "number" ? 0 : GONE]; }
      return [name, cleanJson(one)];
    }));
  };

  for (const one of answers) {
    const url = `${one.secure ? "https" : "http"}://${one.host.toLowerCase().replace(one.secure ? /:443$/ : /:80$/, "")}`;
    const at = one.path.indexOf("?"), where = at < 0 ? one.path : one.path.slice(0, at);
    const place = clean(where, "*").split("/").map(part => looksRandom(part) ? (removed++, "*") : part).join("/");
    const query = at < 0 ? "" : "?" + one.path.slice(at + 1).split("&").map(part => {
      const [name, ...rest] = part.split("="), value = rest.join("=");
      let plain = name; try { plain = decodeURIComponent(name); } catch {}
      if (value && (isSecretName(plain) || looksRandom(value))) { removed++; return `${name}=*`; }
      return clean(part, "*");
    }).join("&");
    const key = `${one.method} ${url}${place}${query}`;
    if (one.problem) { skipped.push(`${key} ${one.problem}`); continue; }

    const headers = {};
    let encoding, type = "";
    for (let i = 0; i < one.headers.length; i += 2) {
      const name = one.headers[i], low = name.toLowerCase();
      if (low === "content-encoding") encoding = one.headers[i + 1].toLowerCase();
      if (low === "content-type") type = one.headers[i + 1];
      if (NOISE.test(name)) continue;
      let value = clean(one.headers[i + 1]);
      if (low === "set-cookie") { value = value.replace(/=[^;]*/, `=${GONE}`); removed++; } else if (isSecretName(name) && !/^(www-authenticate|access-control-.*|x-ratelimit.*)$/i.test(name)) { value = GONE; removed++; }
      const before = Object.keys(headers).find(other => other.toLowerCase() === low);
      if (before) headers[before] = [headers[before], value].flat(); else headers[name] = value;
    }
    let body = Buffer.from(one.body, "base64");
    try { if (/^(gzip|x-gzip|deflate)$/.test(encoding)) body = unzipSync(body); else if (encoding === "br") body = brotliDecompressSync(body); else if (encoding && encoding !== "identity" && body.length) throw new Error(encoding); } catch { skipped.push(`${key} is packed in a way that cannot be read (${encoding})`); continue; }
    const answer = { ...(one.status !== 200 && { status: one.status }) }, text = body.toString("utf8"), isText = Buffer.from(text).equals(body) && !text.includes("\0");
    let json;
    if (/\bjson\b/i.test(type)) try { json = JSON.parse(text); } catch {}
    if (json !== undefined) {
      answer.json = cleanJson(json);
      if (/^application\/json$/i.test(type)) for (const name of Object.keys(headers)) if (name.toLowerCase() === "content-type") delete headers[name];
    } else if (isText && body.length && body.length <= 4096) answer.text = clean(text);
    else if (body.length) later.push([answer, isText ? Buffer.from(clean(text)) : body, one, type]);
    if (Object.keys(headers).length) answer.headers = headers;
    if (!entries.has(key)) entries.set(key, []);
    entries.get(key).push(answer);
  }

  for (const [answer, body, one, type] of later) {
    const same = [...files].find(([, other]) => other.equals(body))?.[0];
    let name = same;
    if (!name) {
      const last = path.posix.basename(one.path.split("?")[0]).replace(/[^\w.-]/g, "_").replace(/^\.+/, "").slice(-60);
      const base = looksRandom(last) || known.some(value => last.includes(value)) ? "" : last, extension = path.extname(base) || { "text/html": ".html", "text/plain": ".txt", "application/xml": ".xml" }[type.split(";")[0]] || ".bin";
      name = `${files.size + 1}-${base ? path.basename(base, path.extname(base)) : "answer"}${extension}`;
      files.set(name, body);
    }
    answer.file = `${folder}/${name}`;
  }
  // The first address that fits is used, so exact ones come first and those without a query last.
  const rank = key => key.includes("?") ? key.split("*").length - 1 : 1000 + key.split("*").length;
  const mocks = {};
  for (const [key, list] of [...entries].sort(([a], [b]) => rank(a) - rank(b))) {
    const turns = list.filter((one, i) => i === 0 || JSON.stringify(one) !== JSON.stringify(list[i - 1]));
    mocks[key] = turns.length === 1 ? turns[0] : turns;
  }
  return { mocks, files, removed, skipped };
}
