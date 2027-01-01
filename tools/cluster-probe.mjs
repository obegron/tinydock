// Real clusters, as a person uses them: node tools/cluster-probe.mjs [docker | k3s]
// It needs the docker or kubectl command, and pulls small images. The first start of Kubernetes
// takes minutes, so that cluster stays in ~/.cache/tinydock/check, asleep, for the next time.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { freePort } from "../lib/relay.mjs";

const type = process.argv[2] ?? "docker", name = `td-check-${type}-${process.pid}`;
// Not in the folder for temporary files, which is often in memory
const kept = path.join(os.homedir(), ".cache", "tinydock", "check"), own = type === "k3s" ? "k3s" : name, disk = path.join(kept, own);
fs.mkdirSync(kept, { recursive: true });
const cli = fileURLToPath(new URL("../bin/tinydock.mjs", import.meta.url)), port = await freePort();
const tinydock = (...args) => { console.log("tinydock", ...args); return execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 15 * 60000 }); };
// The address of the cluster, and for Kubernetes its own file: never this computer's usual ones
let env;
const start = () => { env = { ...process.env, DOCKER_HOST: undefined, KUBECONFIG: undefined, ...Object.fromEntries([...tinydock("cluster", "--type", type, "--nodes", "2", "--name", name, "--port", String(port), "--disk", disk, "--detach").matchAll(/^export (\w+)=(.+)$/gm)].map(([, key, value]) => [key, value.replace(/^'(.*)'$/, "$1")])) }; assert.ok(env[type === "k3s" ? "KUBECONFIG" : "DOCKER_HOST"], "the cluster gave no address"); };
const run = (command, ...args) => { const { status, stdout, stderr } = spawnSync(command, args, { env, encoding: "utf8", timeout: 180000 }); return { status, out: stdout?.trim(), all: `${stdout}${stderr}`.trim() }; };
const good = (...args) => { const { status, out, all } = run(...args); assert.equal(status, 0, `${args.join(" ")}: ${all}`); return out; };
const until = async (what, test) => { for (let i = 0; ; i++) { const found = await test(); if (found) return found; assert.ok(i < 90, `${what} took too long`); await sleep(1000); } };
const page = url => fetch(url, { signal: AbortSignal.timeout(5000) }).then(res => res.status === 200 && res.text(), () => undefined);

const checks = {
  async docker() {
    const docker = (...args) => good("docker", ...args), web = await freePort();
    docker("service", "create", "-q", "--name", "site", "--replicas", "2", "-p", `${web}:80`, "nginx:alpine");
    await until("the service", () => page(`http://127.0.0.1:${web}/`));
    // One on each VM. A name that is the beginning of another's ID stays a name.
    docker("run", "-d", "--name", "first", "alpine", "sleep", "9999");
    const id = docker("run", "-d", "--name", "second", "alpine", "sleep", "9999"), short = id.slice(0, 4);
    docker("run", "-d", "--name", short, "alpine", "sleep", "9999");
    docker("rm", "-f", short);
    assert.deepEqual(docker("ps", "--format", "{{.Names}}", "--filter", "name=first", "--filter", "name=second").split("\n").sort(), ["first", "second"]);
    assert.match(run("docker", "rename", "first", "second").all, /already in use/);
    // At the same moment: one volume for both, and one container for a name
    const together = (...lists) => Promise.all(lists.map(args => new Promise(resolve => execFile("docker", args, { env, timeout: 180000 }, error => resolve(!error)))));
    const user = one => ["run", "-d", "--name", one, "-v", "both:/d", "alpine", "sleep", "9999"];
    assert.deepEqual(await together(user("left"), user("right")), [true, true]);
    docker("exec", "left", "sh", "-c", "echo one >/d/file");
    assert.equal(docker("exec", "right", "cat", "/d/file"), "one");
    assert.equal(docker("volume", "ls", "-q", "--filter", "name=both"), "both");
    assert.deepEqual((await together(user("same"), user("same"))).sort(), [false, true]);
    docker("rm", "-f", "left", "right", "same");
    // The name of a container on a VM that is paused, and the beginning of an ID on VM 1
    const on = JSON.parse(await page(`http://127.0.0.1:${port}/containers/json`)), of = number => on.find(({ VM, Names }) => VM === number && /^\/(first|second)$/.test(Names[0]));
    const name2 = of(2).Names[0].slice(1), beginning = of(1).Id.slice(0, 5);
    docker("rename", name2, beginning);
    tinydock("pause", `${name}/2`);
    try { assert.match(run("docker", "rm", "-f", beginning).all, /VM 2, which is paused/); } finally { tinydock("resume", `${name}/2`); }
    docker("rename", beginning, name2);
    assert.match(docker("system", "df", "--format", "{{.Type}} {{.TotalCount}}"), /Containers [4-9]/);
    // Its first container must be on VM 1, where the volume is already. Later ones find what it has written.
    docker("volume", "create", "stays");
    docker("run", "--rm", "-v", "stays:/d", "--volumes-from", of(1).Id, "alpine", "sh", "-c", "echo here >/d/file");
    for (let i = 0; i < 2; i++) assert.equal(docker("run", "--rm", "-v", "stays:/d", "alpine", "cat", "/d/file"), "here");
    docker("volume", "rm", "stays");
    // Both disks go back together.
    const marker = text => [1, 2].map(n => tinydock("exec", "--vm", `${name}/${n}`, text ? `echo ${text} >/mnt/data/marker; sync` : "cat /mnt/data/marker").trim());
    marker("before");
    tinydock("checkpoint", "--vm", name);
    marker("after");
    tinydock("reset", "--vm", name);
    assert.deepEqual(marker(), ["before", "before"]);
    assert.deepEqual(fs.readdirSync(disk).filter(file => /reset/.test(file)), []);
    docker("volume", "create", "data");
    docker("run", "--rm", "-v", "data:/d", "alpine", "sh", "-c", "echo kept >/d/file");
    return async () => {
      assert.equal(docker("run", "--rm", "-v", "data:/d", "alpine", "cat", "/d/file"), "kept");
      assert.equal(docker("inspect", "-f", "{{.State.Running}}", "second"), "true");
      await until("the service after waking up", () => page(`http://127.0.0.1:${web}/`));
    };
  },
  async k3s() {
    const kubectl = (...args) => good("kubectl", ...args), ready = () => run("kubectl", "get", "nodes", "--no-headers").out?.split("\n").filter(line => / Ready /.test(line)).length === 2;
    await until("both nodes", ready);
    kubectl("delete", "deployment", "web", "--ignore-not-found"); // of the last time
    kubectl("create", "deployment", "web", "--image=nginx:alpine", "--replicas=2");
    kubectl("rollout", "status", "deployment/web", "--timeout=170s");
    return async () => {
      await until("both nodes after waking up", ready);
      kubectl("rollout", "status", "deployment/web", "--timeout=170s");
      assert.equal(kubectl("exec", "deploy/web", "--", "echo", "inside"), "inside");
    };
  },
};

let running = false, fine = false;
const stop = () => { running = false; tinydock("stop", name); };
try {
  assert.ok(Object.hasOwn(checks, type), "docker or k3s");
  start(); running = true;
  const again = await checks[type]();
  stop();
  assert.ok(fs.existsSync(path.join(disk, "asleep")), "the cluster did not go to sleep");
  start(); running = true;
  await again();
  stop();
  fine = true;
  console.log(`cluster ${type}: fine`);
} finally {
  if (running) try { stop(); } catch (error) { console.error(error.message); }
  // What failed could be broken: the next time begins anew.
  if (type !== "k3s" || !fine) fs.rmSync(disk, { recursive: true, force: true });
}
