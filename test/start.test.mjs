import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { METHODS, OPTIONS } from "../lib/start.mjs";

const types = fs.readFileSync(new URL("../lib/index.d.ts", import.meta.url), "utf8");
const body = name => new RegExp(`interface ${name}[^{]*\\{\\n([\\s\\S]*?)\\n\\}`).exec(types)[1];

test("start() has the options and methods that its types promise", () => {
  const options = [body("Common"), body("StartOptions")].flatMap(text => [...text.matchAll(/^ {2}(\w+)(?:\?:|\()/gm)].map(([, name]) => name)).filter(name => name !== "log");
  assert.deepEqual(options.sort(), OPTIONS.filter(name => name !== "log").sort());
  const methods = [...body("RunningVM").matchAll(/^ {2}(\w+)\(/gm)].map(([, name]) => name).filter(name => name !== "close");
  assert.deepEqual(methods.sort(), [...METHODS].sort());
});
