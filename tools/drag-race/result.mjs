// A table of the lanes from GitHub's own times: the wait for a machine counts too.
import fs from "node:fs";
const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GH_TOKEN: token, GITHUB_STEP_SUMMARY: file } = process.env;
const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`, { headers: { Authorization: `Bearer ${token}` } });
if (!res.ok) throw new Error(`GitHub answers ${res.status}`);
const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;
const lanes = (await res.json()).jobs.filter(({ name, conclusion }) => name.startsWith("lane ") && conclusion !== "skipped").map(({ name, conclusion, created_at, started_at, completed_at, steps }) => {
  const tests = steps.find(step => step.name === "Race");
  return { name, conclusion, wait: seconds(created_at, started_at), prepare: tests?.started_at ? seconds(started_at, tests.started_at) : NaN,
    race: tests?.completed_at ? seconds(tests.started_at, tests.completed_at) : NaN, all: seconds(created_at, completed_at) };
}).sort((a, b) => a.all - b.all);
const lines = ["| Lane | Wait for a machine | Prepare it | Docker and tests | From request to result | |", "|---|---:|---:|---:|---:|---|",
  ...lanes.map(({ name, conclusion, wait, prepare, race, all }) => `| ${name.slice(5)} | ${wait} s | ${prepare} s | ${race} s | **${all} s** | ${conclusion} |`)];
console.log(lines.join("\n"));
if (file) fs.appendFileSync(file, lines.join("\n") + "\n");
