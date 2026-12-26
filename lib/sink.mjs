// How tinydock sink shows what relay-sink.cjs has recorded.
import { payloadText } from "./capture.mjs";

const printable = bytes => !/[\0-\x08\x0e-\x1f\ufffd]/.test(bytes.toString("utf8"));
const place = ({ protocol, host, port }) => `${host}${port === { http: 80, https: 443 }[protocol] ? "" : `:${port}`}`;

export function sinkText(entry, withData) {
  const { time, protocol, method, path, query, host, note, bytes, headers, status, again } = entry, data = Buffer.from(entry.data, "base64");
  const what = protocol === "dns" ? `${host} ${query}` : method ? `${method} ${protocol}://${place(entry)}${path}` : place(entry);
  const size = protocol === "dns" || !bytes ? "" : `${bytes} bytes`;
  // The start of the content, when it is text and not shown below
  const first = !withData && !method && data.length && printable(data) ? data.toString("utf8", 0, 100).trim().split(/\r?\n/)[0].replace(/[^\x20-\x7e\xa0-\uffff]/g, ".") : "";
  const line = [new Date(time).toTimeString().slice(0, 8), protocol.padEnd(5), what, size, status && `gets ${status}${again ? " again" : ""}`, note, first].filter(Boolean).join("  ");
  if (!withData) return line;
  const head = [];
  for (let i = 0; i < (headers?.length ?? 0); i += 2) head.push(`${headers[i]}: ${headers[i + 1]}`);
  return [line, ...[Buffer.from(head.join("\n")), data].filter(part => part.length).map(payload => payloadText({ payload }))].join("\n");
}

export function sinkJson({ id, time, headers, data, ...entry }) {
  const content = Buffer.from(data, "base64"), pairs = [];
  for (let i = 0; i < (headers?.length ?? 0); i += 2) pairs.push([headers[i], headers[i + 1]]);
  return JSON.stringify({ time: new Date(time).toISOString(), ...entry, ...(headers && { headers: pairs }), ...(content.length && (printable(content) ? { data: content.toString("utf8") } : { base64: data })) });
}
