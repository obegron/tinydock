import test from "node:test";
import assert from "node:assert/strict";
import { checkCompatibility } from "../lib/snapshot/format.mjs";
import { missing } from "../lib/snapshot/list.mjs";

const here = { format: 3, node: "v26.15.1", arch: "x64", platform: "linux", emulator: "e2", image: "i2" };
const made = { tinydock: "0.21.0", emulator: "0.19.0", image: "0.21.0" };

test("a snapshot that does not fit says which versions it needs", () => {
  assert.deepEqual(missing({ ...here, made }, here), []);
  assert.deepEqual(missing({ ...here, node: "v24.1.0", emulator: "e1", made }, here), ["Node.js 24.1.0", "emulator 0.19.0"]);
  assert.deepEqual(missing({ ...here, image: "i1" }, here), ["VM image of an older tinydock"]);
  assert.throws(() => checkCompatibility({ ...here, emulator: "e1", made }, here), /emulator differs\. It was saved with tinydock 0\.21\.0 \(emulator 0\.19\.0/);
  assert.throws(() => checkCompatibility({ ...here, node: "v24.1.0" }, here), /node differs\. It needs Node\.js v24\.1\.0, and this is v26\.15\.1/);
});
