// How tinydock sink shows what relay-sink.cjs has recorded.
import { payloadText } from "./capture.mjs";
import { plain } from "./plain.mjs";
import { hostPattern } from "./mock.mjs";

// hosts: names or addresses, where * is any text
export function sinkTo(entries, hosts) {
  const wanted = hosts.map(host => new RegExp(hostPattern(host)));
  return entries.filter(({ host }) => wanted.some(one => one.test(host.toLowerCase())));
}

const printable = bytes => !/[\0-\x08\x0e-\x1f\ufffd]/.test(bytes.toString("utf8"));
const place = ({ protocol, host, port }) => `${host}${port === { http: 80, https: 443 }[protocol] ? "" : `:${port}`}`;

export function sinkText(entry, withData) {
  const { time, protocol, method, path, query, host, note, bytes, headers, status, again } = entry, data = Buffer.from(entry.data, "base64");
  const what = protocol === "dns" ? `${host} ${query}` : method ? `${method} ${protocol}://${place(entry)}${path}` : place(entry);
  const size = protocol === "dns" || !bytes ? "" : `${bytes} bytes`;
  // The start of the content, when it is text and not shown below
  const first = !withData && !method && data.length && printable(data) ? data.toString("utf8", 0, 100).trim().split(/\r?\n/)[0].replace(/[^\x20-\x7e\xa0-\uffff]/g, ".") : "";
  const line = [new Date(time).toTimeString().slice(0, 8), protocol.padEnd(5), what, size, status && `gets ${status}${again ? " again" : ""}`, note, first].filter(Boolean).join("  ");
  if (!withData) return plain(line);
  const head = [];
  for (let i = 0; i < (headers?.length ?? 0); i += 2) head.push(`${headers[i]}: ${headers[i + 1]}`);
  return [plain(line), ...[Buffer.from(head.join("\n")), data].filter(part => part.length).map(payload => payloadText({ payload }))].join("\n");
}

// One line for each host, the one that was asked first on top
export function sinkHosts(entries) {
  const hosts = new Map();
  for (const { host, protocol, bytes = 0 } of entries) {
    const one = hosts.get(host) ?? { host, bytes: 0, how: new Map() };
    one.how.set(protocol, (one.how.get(protocol) ?? 0) + 1);
    if (protocol !== "dns") one.bytes += bytes;
    hosts.set(host, one);
  }
  const width = Math.max(...[...hosts.keys()].map(({ length }) => length));
  return [...hosts.values()].map(({ host, bytes, how }) => plain(`${host.padEnd(width)}  ${[...how].map(([protocol, times]) => `${times} ${protocol}`).join(", ")}${bytes ? `  ${bytes} bytes` : ""}`)).join("\n");
}

export function sinkJson({ id, time, headers, data, ...entry }) {
  const content = Buffer.from(data, "base64"), pairs = [];
  for (let i = 0; i < (headers?.length ?? 0); i += 2) pairs.push([headers[i], headers[i + 1]]);
  return JSON.stringify({ time: new Date(time).toISOString(), ...entry, ...(headers && { headers: pairs }), ...(content.length && (printable(content) ? { data: content.toString("utf8") } : { base64: data })) });
}
