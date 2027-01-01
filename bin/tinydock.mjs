#!/usr/bin/env node
// Old Node versions cannot even load the rest, so this comes first.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 15)) {
  console.error(`tinydock needs Node.js 22.15 or newer. This is ${process.versions.node} (${process.execPath}).`);
  process.exit(1);
}
// A program that reads our output, such as head, can end first, and a terminal can close
// (EIO). A running VM goes on, or shuts down cleanly.
for (const stream of [process.stdout, process.stderr]) stream.on("error", error => { if (!["EPIPE", "EIO"].includes(error.code)) throw error; });
await import("../lib/main.mjs");
