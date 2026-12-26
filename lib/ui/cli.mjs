import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { parse, say, usageError } from "../cli.mjs";
import { proof, startUI } from "./server.mjs";

const HELP = `usage: tinydock ui [options]

Opens a page with all your VMs, clusters and snapshots. Start, open, pause and stop them there.
They run on their own: closing the page or stopping tinydock ui with Ctrl-C does not stop them.

  --port PORT   port of the page on this computer (default 23750)
  --no-open     only print the address

The address stays the same, so you can bookmark it. Keep it private: whoever has it can start
VMs on this computer and use a shell in them. --new-address makes a new one.`;

// The key of the page, so that a bookmark goes on working.
export function pageToken(renew, file = path.join(os.homedir(), ".tinydock", "ui-token")) {
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    if (!renew && /^[a-f0-9]{48}$/.test(token)) return token;
  } catch {}
  const token = randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

export async function main(args) {
  const { values } = parse({ command: "ui", args, help: HELP, options: { port: { type: "string", default: "23750" }, "no-open": { type: "boolean" }, "new-address": { type: "boolean" } } });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) usageError("--port must be a number from 1 to 65535", "ui");
  const token = pageToken(values["new-address"]), url = `http://127.0.0.1:${port}/#${token}`;
  let page;
  try { page = await startUI({ port, token }); } catch (error) {
    if (error.code !== "EADDRINUSE") { say(`cannot open the page: ${error.message}`); return 1; }
    // Perhaps by an earlier tinydock ui
    const question = randomBytes(16).toString("hex");
    const answer = await fetch(`http://127.0.0.1:${port}/api/hello?q=${question}`, { signal: AbortSignal.timeout(5000), redirect: "error" }).then(res => res.json()).catch(() => {});
    if (answer?.proof !== proof(token, question)) { say(`port ${port} is in use by another program. Choose another with --port`); return 1; }
    say("the page is already open in another terminal");
  }
  say(`your VMs and snapshots (keep this address private): ${url}`);
  const screen = process.platform !== "linux" || process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  if (!values["no-open"] && screen) {
    const { openWindow } = await import("../web/window.mjs");
    await openWindow(url, say).catch(error => say(`cannot open a window: ${error.message}`));
  }
  if (!page) return new Promise(resolve => setTimeout(resolve, 3000, 0)); // the browser reads its start file
  say("Ctrl-C closes the page. VMs that you started there go on");
  await new Promise(resolve => { for (const name of ["SIGINT", "SIGTERM"]) process.once(name, resolve); });
  page.close();
  return 0;
}
