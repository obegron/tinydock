// Reads a file with answers for --mock and tinydock mock:
//   { "GET https://api.example.com/users/*": { "status": 200, "json": [] } }
// The relay process answers with them, see answerOf in relay-sink.cjs.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { didYouMean } from "./cli.mjs";

const KEYS = ["status", "headers", "json", "text", "file", "delay", "fail", "match", "same"];
const KEY = /^(?:([A-Z]+) )?(?:(https?):\/\/)?([^\s/?]+)([/?]\S*)?$/;
const TYPES = { ".json": "application/json", ".html": "text/html; charset=utf-8", ".xml": "application/xml", ".txt": "text/plain; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".pdf": "application/pdf" };
const MAX = 64 * 2 ** 20;

// some: other hosts have the real internet, so an answer for all of them cannot be meant.
export function readMocks(file, { some = false } = {}) {
  let text, all;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) { throw new Error(`cannot read ${file}: ${error.code ?? error.message}`); }
  try { all = JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON: ${error.message}`); }
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${file} must be an object such as {"GET https://api.example.com/users": {"json": []}}`);
  let size = 0;
  const rules = Object.entries(all).map(([key, value]) => {
    const wrong = message => { throw new Error(`${file}: "${key}" ${message}`); };
    const match = KEY.exec(key);
    if (!match) wrong(`is not an address such as "POST https://api.example.com/v1/*"`);
    const [, method, scheme, host, rest] = match, [where, query] = split(rest ?? "/*");
    const name = host.toLowerCase().replace(/:\d+$/, "");
    const answers = (Array.isArray(value) ? value : [value]).map(one => {
      const ready = answer(one, path.dirname(file), wrong);
      size += ready.body?.length ?? 0;
      return ready;
    });
    if (!answers.length) wrong("has no answer");
    if (size > MAX) throw new Error(`${file}: the answers are larger than ${MAX / 2 ** 20} MB together`);
    return { key, method, scheme, name: pattern(name), host: pattern(host.toLowerCase()), path: pattern(where), query: query === undefined ? undefined : pattern(query), answers };
  });
  if (some) checkSome(rules, file);
  return rules;
}

export function checkSome(rules, file) {
  for (const { key, name } of rules) {
    if (/^\^[.*\\]*\$$/.test(name)) throw new Error(`${file}: "${key}" answers for every host. That works with --network sink, not with the real internet for the others`);
  }
}

const split = text => { const at = text.indexOf("?"); return at < 0 ? [text] : [text.slice(0, at) || "/", text.slice(at + 1)]; };
export const hostPattern = text => pattern(text.toLowerCase());
const pattern = text => `^${text.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`;

function answer(value, folder, wrong) {
  if (typeof value === "string") value = { text: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) wrong('needs an answer such as {"status": 404}');
  for (const key of Object.keys(value)) if (!KEYS.includes(key)) wrong(`has ${key}, which is none of ${KEYS.join(", ")}${didYouMean(key, KEYS)}`);
  const { status = 200, headers = {}, json, text, file, delay, fail, match, same } = value;
  if (match !== undefined && (typeof match !== "string" || !match)) wrong("needs a match that is a text in the request, such as its order number");
  if (same !== undefined && (typeof same !== "string" || !/^[\w-]+$/.test(same))) wrong('needs same to be the name of a header, such as "Idempotency-Key"');
  if (fail !== undefined && !["reset", "hang"].includes(fail)) wrong('has a fail that is not "reset" (the connection breaks) or "hang" (no answer ever comes)');
  if ([json, text, file].filter(one => one !== undefined).length > 1) wrong("can have only one of json, text and file");
  if (!Number.isInteger(status) || status < 200 || status > 599) wrong("needs a status from 200 to 599");
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) wrong('needs headers such as {"Location": "/new"}');
  for (const [name, content] of Object.entries(headers)) {
    try { http.validateHeaderName(name); for (const one of [content].flat()) http.validateHeaderValue(name, String(one)); } catch { wrong(`has a header ${name} that HTTP does not allow`); }
  }
  let ms = 0;
  if (delay !== undefined) {
    const match = typeof delay === "string" && /^(\d+(?:\.\d+)?)\s*(ms|s)$/.exec(delay);
    ms = match ? Number(match[1]) * (match[2] === "s" ? 1000 : 1) : typeof delay === "number" ? delay : NaN;
    if (!(ms >= 0 && ms <= 3600000)) wrong('needs a delay such as "500ms" or "2s"');
  }
  let body = Buffer.alloc(0), type;
  if (json !== undefined) { body = Buffer.from(JSON.stringify(json)); type = TYPES[".json"]; }
  if (text !== undefined) { if (typeof text !== "string") wrong("needs a text in quotes. For an object, use json"); body = Buffer.from(text); type = TYPES[".txt"]; }
  if (file !== undefined) {
    if (typeof file !== "string") wrong("needs a file name in quotes");
    try { body = fs.readFileSync(path.resolve(folder, file)); } catch (error) { wrong(`cannot read ${file}: ${error.code ?? error.message}`); }
    type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  }
  const own = Object.keys(headers).map(name => name.toLowerCase());
  return { status, headers: { ...(type && !own.includes("content-type") && { "Content-Type": type }), ...Object.fromEntries(Object.entries(headers).map(([name, content]) => [name, Array.isArray(content) ? content.map(String) : String(content)])) },
    body: body.toString("base64"), delay: ms, fail, match, same: same?.toLowerCase() };
}

export function mocksText(rules, sink = false) {
  if (!rules.length) return sink ? "no answers of its own: HTTP and HTTPS get 200 ok" : "no answers of its own";
  return rules.map(({ key, answers }) => `${key}  ${answers.map(({ status, delay, fail }) => [delay && `after ${delay / 1000} s`, fail === "hang" ? "no answer" : fail === "reset" ? "breaks" : status].filter(Boolean).join(" ")).join(", then ")}`).join("\n");
}
