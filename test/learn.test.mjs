import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { same, wrap } from "../lib/learn/cli.mjs";
import { lessons } from "../lib/learn/lessons.mjs";

test("the commands of a lesson are only for the lesson's own machines", () => {
  for (const { title, machines, steps } of lessons) {
    for (const name of machines) assert.match(name, /^learn/, title);
    for (const { text, run } of steps) {
      assert.ok(text, run);
      // Each runs in the shell of the player's computer, also on Windows.
      assert.match(run, /^tinydock [^'|;<>$`]*("[^"]*")?$/, run);
      const named = [...run.replace(/".*"/, "").matchAll(/--(?:vm|name) (\S+)/g)].map(([, name]) => name);
      for (const name of named) assert.ok(machines.includes(name), run);
      if (!named.length && !run.startsWith("tinydock link")) assert.ok(machines.includes("learn"), run);
    }
  }
});

test("a typed command is the same with other quotes and spaces", () => {
  assert.ok(same(" tinydock exec  'docker ps'", 'tinydock exec "docker ps"'));
  assert.ok(!same("tinydock exec 'docker ps -a'", 'tinydock exec "docker ps"'));
});

test("texts fit a narrow screen", () => {
  assert.equal(wrap("one two three", 7), "one two\nthree");
  assert.equal(wrap("a-very-long-word b", 5), "a-very-long-word\nb");
  for (const { steps } of lessons) for (const { text, after = "" } of steps) for (const line of wrap(`${text} ${after}`, 54).split("\n")) assert.ok(line.length <= 54, line);
});

test("tinydock learn without a terminal says what to do", () => {
  const run = (...args) => spawnSync(process.execPath, ["bin/tinydock.mjs", "learn", ...args], { encoding: "utf8", input: "" });
  assert.match(run().stderr, /--play/);
  assert.match(run("99").stderr, /numbers 1 to/);
  assert.equal(run("--help").status, 0);
});
