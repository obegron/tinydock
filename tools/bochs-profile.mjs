// Summarize Node 26 --cpu-prof samples taken inside Bochs scheduler ticks.
// Always keep bochs.symbols next to the exact WASM produced by the same link.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [build, folder] = process.argv.slice(2);
if (!build || !folder) throw new Error("Usage: node tools/bochs-profile.mjs BOCHS_DIR PROFILE_DIR");

const symbols = new Map();
for (const line of fs.readFileSync(path.join(build, "bochs.symbols"), "utf8").trim().split("\n")) {
  const colon = line.indexOf(":");
  assert.ok(colon > 0, "Invalid symbol map");
  symbols.set(Number(line.slice(0, colon)), line.slice(colon + 1).replace(/\\([\da-f]{2})/gi,
    (_, hex) => String.fromCharCode(parseInt(hex, 16))));
}

// V8 reports the function body offset in columnNumber. A symbol build
// can have the same size as a release but a different function order.
function functionOffsets(bytes) {
  const module = new WebAssembly.Module(bytes);
  const offsets = Array(WebAssembly.Module.imports(module).filter(i => i.kind === "function").length);
  let pos = 8;
  function readUint() {
    let n = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes.readUInt8(pos++);
      n += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return n;
    }
    throw new Error("Invalid WASM section length");
  }
  while (pos < bytes.length) {
    const id = bytes[pos++];
    const size = readUint();
    if (id === 10) {
      const count = readUint();
      for (let i = 0; i < count; i++) {
        const length = readUint();
        offsets.push(pos);
        pos += length;
      }
      return offsets;
    }
    pos += size;
  }
  throw new Error("Missing WASM code section");
}

const offsets = functionOffsets(fs.readFileSync(path.join(build, "bochs.wasm")));
const hits = new Map();
let total = 0;
for (const file of fs.readdirSync(folder).filter(name => name.endsWith(".cpuprofile"))) {
  const { nodes } = JSON.parse(fs.readFileSync(path.join(folder, file)));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const stack = nodes.filter(({ callFrame: f }) => f.functionName === "tick" && f.url.endsWith("/bochs-scheduler.mjs"));
  while (stack.length) {
    const { callFrame, hitCount, children = [] } = stack.pop();
    for (const id of children) stack.push(byId.get(id));
    const match = /^wasm-function\[(\d+)\]$/.exec(callFrame.functionName);
    if (!match || !hitCount) continue;
    const index = Number(match[1]);
    assert.equal(callFrame.columnNumber, offsets[index], "Profile does not match Bochs WASM offsets: " + file);
    assert.ok(symbols.has(index), "Missing WASM symbol " + index);
    hits.set(index, (hits.get(index) ?? 0) + hitCount);
    total += hitCount;
  }
}
assert.ok(total, "No Bochs scheduler WASM samples");
console.log(total + " WASM self samples during scheduler ticks");
for (const [index, count] of [...hits].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
  console.log((100 * count / total).toFixed(2) + "%", count, symbols.get(index));
}
