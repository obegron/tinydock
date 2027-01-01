// Snapshots on the command line. Only restore trusted ones: they are the memory of a program.
import { globSync } from "node:fs";
import { checkEmulator, distOptions, jitFlag, localDist, resolveBochs, resolveDist } from "../dist.mjs";
import { checkConfig, hostCommand } from "./tests.mjs";
import { save, restore as restoreVM, runTests, alias, aliases, unalias } from "./index.mjs";
import { localPath, pinnedSource, packedTransfer, storageCommand } from "./transfer.mjs";
import { cacheCommand } from "./cache.mjs";
import { commandProblem, didYouMean, mebibytes, say, setting } from "../cli.mjs";
import { checkName } from "../registry.mjs";
import { detach, detached, detachedReady, onAbandoned, STOP_SIGNALS } from "../detach.mjs";
import { describeError } from "../proxy-env.mjs";
import { parseArgs } from "node:util";
import { snapshotIn, validHash } from "./format.mjs";

const options = {
  json: { type: "boolean" },
  timings: { type: "boolean" }, "setup-timeout-ms": { type: "string" },
  each: { type: "string", multiple: true }, jobs: { type: "string" },
  bind: { type: "string" }, disk: { type: "string" }, "disk-size": { type: "string" },
  "key-file": { type: "string" }, "new-key-file": { type: "string" }, digest: { type: "string" },
  dist: { type: "string" },
  "pack-dir": { type: "string" }, reupload: { type: "boolean" },
  "pack-digest": { type: "string" }, base: { type: "string" }, "base-digest": { type: "string" },
  title: { type: "string" }, network: { type: "string" }, mem: { type: "string" }, jit: { type: "boolean" }, "no-jit": { type: "boolean" },
  map: { type: "string", multiple: true, default: [] }, port: { type: "string" }, name: { type: "string" }, detach: { type: "boolean", short: "d" }, "help-all": { type: "boolean" },
  pull: { type: "string" }, "no-docker": { type: "boolean" }, exec: { type: "string" }, help: { type: "boolean", short: "h" },
};

const HELP = `usage: tinydock snapshot save DIR [-- COMMAND]      save a VM with everything that runs in it
       tinydock snapshot restore DIR              start a copy of it, in about a second
       tinydock snapshot test DIR -- COMMAND      run COMMAND with a copy, and stop it
       tinydock snapshot list [DIR ...] [--json]  what you have, and what works here
       tinydock snapshot alias NAME DIR           a name for it, used as @NAME

For example, start an app once and begin from there every time:
  tinydock snapshot save ./my-app --disk ./my-app.img -- docker compose up -d --wait
  tinydock snapshot restore ./my-app

A snapshot holds the VM's memory, with its secrets. Start only those that you trust.
Each needs the emulator, VM image and Node.js version that it was saved with.

save, restore and test have more options: tinydock snapshot save --help
Moving, packing and encrypting snapshots: tinydock snapshot copy --help. Everything: --help-all`;
const SAVE = `usage: tinydock snapshot save DIR [options] [-- COMMAND [ARG ...]]

Starts a VM, prepares it and saves it in the new folder DIR.

  -- COMMAND            prepare it from this computer, with DOCKER_HOST set. Containers that it
                        leaves running are part of the snapshot
  --exec SCRIPT         prepare it with a shell script in the VM. It stops at the first error
  --pull IMAGE          an image to have in it, before the script runs
  --disk FILE           keep Docker's data on a disk image while saving, for images that do not fit
                        in memory. The snapshot gets a copy of it
  --disk-size SIZE      size of a new disk image (default 20G)
  --mem SIZE            memory of the VM, such as 2g (default 1536m, at most 3g)
  --no-docker           plain Linux without Docker (default 256m)
  --title NAME          a name for tinydock snapshot list
  --network LIST        what the VM can reach (see tinydock --help). Not part of the snapshot
  --no-jit              less memory, slower long work (see tinydock --help). Not part of the snapshot
  --setup-timeout-ms N  limit for the preparation (default 600000 for --exec, none for COMMAND)
  --timings             print how long each step takes
  --dist DIR            VM image folder, also TINYDOCK_DIST`;
const RESTORE = `usage: tinydock snapshot restore DIR|@NAME [options]

Starts a copy of a saved VM, and runs it until Ctrl-C. Its changes are lost then, and the
snapshot stays as it is.

  -d, --detach          run in the background. See tinydock stop
  --name NAME           a name for tinydock list, exec and stop (default: from the snapshot)
  --port PORT           port of the Docker API on this computer (default: a free one)
  --map HOST:PUBLISHED  open a published port under another number on this computer. PUBLISHED is
                        the number from docker ps, such as 8080 for 8080->80 (repeatable)
  --bind ADDR           address for the API and the published ports (default 127.0.0.1). Copies that
                        run at the same time can use 127.0.0.2, 127.0.0.3, ... (not on macOS)
  --exec SCRIPT         only run a shell script in the VM, print its output and stop
  --network LIST        what the VM can reach (see tinydock --help)
  --no-jit              less memory, slower long work (see tinydock --help)
  --timings, --dist DIR as for save`;
const TEST = `usage: tinydock snapshot test DIR|@NAME [options] -- COMMAND [ARG ...]
       tinydock snapshot test DIR|@NAME --each GLOB [--jobs N] -- COMMAND [ARG ...] {}

Runs COMMAND on this computer with DOCKER_HOST set to a copy of the VM, stops it, and ends
with the result of COMMAND.

  --each GLOB           run COMMAND once for every file that matches, each time with a new VM and
                        several at once. {} is the file; without it, it is the last argument
  --jobs N              how many at the same time (default: from the CPU cores and free memory)
  --bind, --map, --network, --no-jit, --timings, --dist as for restore`;
const STORAGE = `Moving and storing snapshots. REF is a folder, @NAME or a digest in the cache
tinydock snapshot pack DIR|DIGEST|@NAME NEW_DIR [--base PACK_DIR --base-digest sha256:DIGEST]
tinydock snapshot restore PACK_DIR --pack-digest sha256:DIGEST
tinydock snapshot verify PACK_DIR --pack-digest sha256:DIGEST
tinydock snapshot push PACK_DIR s3://BUCKET/PREFIX --pack-digest sha256:DIGEST [--reupload]
tinydock snapshot pull s3://BUCKET/PREFIX@sha256:DIGEST --pack-dir NEW_DIR [--base PACK_DIR --base-digest sha256:DIGEST]
tinydock snapshot push-encrypted REF oci://HOST/REPO:TAG|s3://BUCKET/PREFIX --key-file FILE
tinydock snapshot pull-encrypted PINNED_REMOTE NEW_DIR --key-file FILE
tinydock snapshot keygen NEW_KEY_FILE
tinydock snapshot encrypt REF NEW_DIR --key-file FILE
tinydock snapshot rekey ENCRYPTED_DIR NEW_DIR --key-file FILE --new-key-file FILE [--digest sha256:DIGEST]
tinydock snapshot decrypt ENCRYPTED_DIR NEW_DIR --key-file FILE [--digest sha256:DIGEST]
tinydock snapshot alias NAME DIR|CACHED_DIGEST
tinydock snapshot alias NAME PACK_DIR --pack-digest sha256:DIGEST
tinydock snapshot aliases
tinydock snapshot unalias NAME
tinydock snapshot cache ls|du
tinydock snapshot cache rm sha256:DIGEST
tinydock snapshot inspect REF [--pack-digest sha256:DIGEST]
tinydock snapshot verify REF (remote references require a digest)
tinydock snapshot copy SOURCE DEST (native directories or oci-layout:///absolute/path)
tinydock snapshot push SOURCE oci://HOST/REPO:TAG|s3://BUCKET/PREFIX
tinydock snapshot pull oci://HOST/REPO@sha256:DIGEST|s3://BUCKET/PREFIX@sha256:DIGEST

See docs/oci-snapshots.md and docs/snapshot-encryption.md.`;

function usageError(message) {
  console.error(`tinydock snapshot: ${message}\nRun tinydock snapshot --help for usage.`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const separator = ["test", "save"].includes(argv[0]) ? argv.indexOf("--") : -1;
const command = separator === -1 ? [] : argv.splice(separator).slice(1);
let args;
try {
  args = parseArgs({ args: argv, allowPositionals: true, options });
} catch (error) {
  const option = /^Unknown option '([^']*)'/.exec(error.message)?.[1];
  usageError(option ? `unknown option ${option}${didYouMean(option, Object.keys(options).map(name => "--" + name))}` : error.message.split(/\. |\n/)[0]);
}
const { values, positionals } = args;
const [action, dir] = positionals;
const restore = action === "restore" || action === "test";
const runtime = restore || action === "save";
const packDigest = values["pack-digest"];
const packDir = values["pack-dir"];
const baseDigest = values["base-digest"];
const count = { "push-encrypted": 3, "pull-encrypted": 3, keygen: 2, rekey: 3, encrypt: 3, decrypt: 3, test: 2, alias: 3, aliases: 1, unalias: 2, pack: 3, cache: { ls: 2, du: 2, rm: 3 }[dir], inspect: 2, verify: 2, copy: 3, push: 3, pull: 2, save: 2, restore: 2 };
const docker = !values["no-docker"];
const invalid = !runtime && (!docker || values.exec !== undefined || values.map.length);
const packedPull = action === "pull" && !!packDir;
const packedPush = action === "push" && !!packDigest;
const badPack = (values.reupload && !packedPush) || (packDir !== undefined && !packedPull) || (packDigest !== undefined &&
  (!["restore", "test", "inspect", "verify", "push", "alias"].includes(action) || !validHash(packDigest) ||
    (action !== "alias" && (validHash(dir) || dir?.startsWith("@")))));
const badBase = (values.base !== undefined || baseDigest !== undefined) &&
  ((action !== "pack" && !packedPull) || !values.base || validHash(values.base) || !validHash(baseDigest));
if (values.help || values["help-all"] || !action || action === "help") {
  const page = values["help-all"] ? [HELP, SAVE, RESTORE, TEST, STORAGE].join("\n\n") : { save: SAVE, restore: RESTORE, test: TEST }[action] ?? (action && !["help", "list", "ls"].includes(action) ? STORAGE : HELP);
  console.log(page);
  process.exit(action || values.help || values["help-all"] ? 0 : 2);
}

if (action === "list" || action === "ls") {
  const { list } = await import("./list.mjs"), { duration, table } = await import("../vms.mjs");
  const all = await list({ dist: values.dist, folders: positionals.slice(1) }).catch(error => { console.error(error.message); process.exit(1); });
  if (values.json) console.log(JSON.stringify(all, null, 2));
  else if (!all.length) console.error("no snapshots found. Name the folder of one that was copied here");
  else console.log(table([["SNAPSHOT", "AGE", "SIZE", "TINYDOCK", "EMULATOR", "VM IMAGE", "NODE.JS", "WORKS HERE"], ...all.map(item => [item.name ? `${item.name} (${item.dir})` : item.dir,
    duration(Date.now() - Date.parse(item.saved)), `${(item.bytes / 2 ** 30).toFixed(1)} GB`, item.made.tinydock ?? "older", item.made.emulator ?? "older", item.made.image ?? "older", item.made.node,
    item.works === undefined ? "run tinydock once to see" : item.works ? "yes" : "no: needs " + item.needs.join(", ")])]));
  process.exit(0);
}
if (!Object.hasOwn(count, action)) usageError("unknown command " + action + didYouMean(action, ["list", ...Object.keys(count)]));
if (action === "cache" && !Number.isInteger(count.cache)) usageError("Expected cache ls, du or rm");
if (action === "restore" && positionals.length > 2) usageError("restore takes only the folder. To run a command with a copy: tinydock snapshot test DIR -- COMMAND");
if (positionals.length !== count[action]) usageError({ save: "name a new folder for the snapshot", restore: "name the folder of the snapshot, or @NAME. See tinydock snapshot list" }[action] ?? "wrong number of arguments for " + action);
if (action === "save" && separator !== -1 && (!command.length || !docker)) {
  usageError(command.length ? "-- COMMAND needs a VM with Docker" : "-- needs a command");
}
if (action === "test" && (!command.length || values.exec !== undefined)) {
  usageError("Expected snapshot test REF -- COMMAND [ARG ...]");
}
const crypt = ["encrypt", "decrypt", "rekey", "push-encrypted", "pull-encrypted"].includes(action);
if (crypt ? !values["key-file"] : values["key-file"] !== undefined) {
  usageError("Use --key-file FILE only with encrypt, decrypt, rekey, push-encrypted or pull-encrypted");
}
if (action === "rekey" ? !values["new-key-file"] : values["new-key-file"] !== undefined) {
  usageError("--new-key-file FILE is required for rekey only");
}
if (values.digest !== undefined && (!["decrypt", "rekey"].includes(action) || !validHash(values.digest))) {
  usageError("--digest requires decrypt or rekey and a full sha256:DIGEST");
}
if (badBase) usageError("Provide --base DIR and --base-digest sha256:DIGEST together for pack or packed pull");
if (badPack) usageError("Check --pack-digest, --pack-dir and --reupload for " + action);
if (invalid || (restore && !docker)) usageError("--no-docker is for save, --exec for save and restore, and --map for restore and test");
if (values.pull !== undefined && (action !== "save" || !docker)) usageError("--pull is for save, with Docker");
if (values.disk !== undefined && (action !== "save" || !docker)) usageError("--disk is for save, with Docker. A restore finds its own disk");
if (["port", "name", "detach"].some(name => values[name] !== undefined) && (action !== "restore" || values.exec !== undefined)) usageError("--port, --name and --detach are for restore without --exec");
if (values.port !== undefined && !(/^\d+$/.test(values.port) && +values.port > 0 && +values.port < 65536)) usageError("--port must be a number from 1 to 65535");
if (values.mem !== undefined && !(mebibytes(values.mem) >= 64)) usageError("--mem must be a size such as 2048 or 2g");
if (values.name !== undefined) try { checkName(values.name); } catch (error) { usageError(error.message); }
if (values["disk-size"] !== undefined && values.disk === undefined) usageError("--disk-size requires --disk");
if (values.mem !== undefined && (restore || !runtime)) usageError("--mem applies to save only; a restore keeps the saved size");
if (values.bind !== undefined && (!restore || values.exec !== undefined)) usageError("--bind requires test, or restore without --exec");
if (values.title !== undefined && action !== "save") usageError("--title requires save");
if (values.network !== undefined && (!runtime || !docker)) usageError("--network is for save, restore and test, with Docker");
if ((values.jit || values["no-jit"]) && !runtime) usageError("--no-jit requires save, restore or test");
values.jit = jitFlag(values);
if (values.timings && !runtime) usageError("--timings requires save, restore or test");
if (values.each === undefined ? values.jobs !== undefined : action !== "test" || values.bind !== undefined || values.map.length) {
  usageError("--each requires test without --bind or --map, and --jobs requires --each");
}
if (values.jobs !== undefined && !(/^[1-9]\d*$/.test(values.jobs) && Number(values.jobs) < 255)) usageError("--jobs must be an integer from 1 to 254");
const timeout = values["setup-timeout-ms"];
if (timeout !== undefined && (action !== "save" || (values.exec === undefined && !command.length) ||
  !/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2147483647)) {
  usageError("--setup-timeout-ms requires save with --exec or a host command, and an integer from 1 to 2147483647");
}

const distDir = localDist({ ...distOptions(), explicit: values.dist ?? process.env.TINYDOCK_DIST });
const started = performance.now();
const log = msg => detached ? say(msg) : console.error(`[${((performance.now() - started) / 1000).toFixed(3)}s] ${msg}`);
const controller = new AbortController();
const { signal } = controller;
for (const name of STOP_SIGNALS) process.once(name, () => controller.abort());
onAbandoned(() => controller.abort());
if (command.length) {
  const problem = commandProblem(command);
  if (problem) { console.error(problem); process.exit(127); }
}
if (values.detach && !detached) process.exit(await detach(["snapshot", ...process.argv.slice(2)], values.name ?? "snapshot-" + dir));

async function main() {
  if (crypt || action === "keygen") {
    const { generateKey, encrypt, decrypt, rekey, pushEncrypted, pullEncrypted } = await import("./index.mjs");
    signal.throwIfAborted();
    if (action === "keygen") return generateKey(dir);
    const operation = { encrypt, decrypt, rekey, "push-encrypted": pushEncrypted, "pull-encrypted": pullEncrypted }[action];
    const result = await operation(dir, positionals[2], {
      keyFile: values["key-file"], newKeyFile: values["new-key-file"], digest: values.digest, signal,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === "alias" || action === "aliases" || action === "unalias") {
    const result = action === "alias" ? await alias(dir, positionals[2], { packDigest })
      : action === "aliases" ? await aliases() : await unalias(dir);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const base = values.base ? { dir: localPath(values.base), pin: baseDigest } : undefined;
  if (packedPush || packedPull) {
    const result = await packedTransfer(positionals, { packDigest, packDir, base, reupload: values.reupload }, distDir, signal);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === "pack") {
    const { pack } = await import("./packs.mjs");
    const pinned = await pinnedSource(dir, signal);
    if (pinned?.packDigest) throw new Error("Cannot repack a packed alias");
    const dest = positionals[2];
    if (!dest || validHash(dest)) throw new Error("Expected a new local pack directory");
    if (base) console.error("Shared packs can retain secrets from the base snapshot.");
    const result = await pack(pinned?.dir ?? snapshotIn(localPath(dir)), localPath(dest), base, signal, pinned?.index);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!runtime) {
    const result = action === "cache"
      ? await cacheCommand(dir, positionals[2], signal)
      : await storageCommand(positionals, distDir, signal, packDigest);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (values.map.length && (!restore || values.exec !== undefined)) {
    throw new Error("--map requires restore without --exec");
  }
  checkEmulator();
  if (action === "test") checkConfig(process.env); // before a download
  await resolveDist({ ...distOptions(), explicit: values.dist ?? process.env.TINYDOCK_DIST, say: log });
  await resolveBochs({ say: log });
  signal.throwIfAborted();
  const common = { dist: distDir, signal, log, jit: values.jit, network: values.network };
  if (values.timings) common.onTiming = event => console.error("[timing] " + JSON.stringify(event));
  if (action === "test" && values.each) {
    const files = [...new Set(values.each.flatMap(pattern => globSync(pattern).sort()))];
    if (!files.length) throw new Error("No files match " + values.each.join(" "));
    process.exitCode = await runTests(dir, command, { ...common, packDigest, files, jobs: values.jobs && Number(values.jobs) });
    return;
  }
  if (action === "test") {
    process.exitCode = await runTests(dir, command, { ...common, shareJit: false, packDigest, map: values.map, bind: values.bind });
    return;
  }
  if (!restore) {
    const result = await save(dir, { ...common, docker, title: values.title,
      disk: values.disk, diskSize: values["disk-size"],
      mem: values.mem === undefined ? undefined : mebibytes(values.mem),
      pull: values.pull, exec: values.exec, prepare: command.length ? hostCommand(command) : undefined, onSetupOutput: text => process.stderr.write(text), setupTimeoutMs: timeout === undefined ? undefined : Number(timeout) });
    // Already shown live on stderr. A pipe or file still gets it on stdout.
    if (!process.stdout.isTTY) process.stdout.write(result.output);
    log(`Start it with: tinydock snapshot restore ${/^[\w@.\/:\\-]+$/.test(dir) ? dir : JSON.stringify(dir)}`);
    return;
  }
  const vm = await restoreVM(dir, { ...common, shareJit: false, packDigest, map: values.map, bind: values.bind, name: values.name, port: values.exec === undefined ? Number(values.port ?? 0) : undefined,
    autoForward: values.exec === undefined });
  try {
    if (vm.dockerHost && values.exec === undefined) {
      const line = setting("DOCKER_HOST", vm.dockerHost);
      if (detached) {
        say(`${vm.name} runs in the background. Stop it with tinydock stop ${vm.name}`);
        detachedReady(line);
      } else console.log(line);
      const reason = await vm.closed;
      if (reason.name !== "AbortError") throw reason;
    } else {
      process.stdout.write(await vm.exec(values.exec ?? "uptime"));
    }
  } finally { await vm.close(); }
}

try {
  await main();
} catch (e) {
  const text = signal.aborted ? "interrupted" : describeError(e) + (e.code === "EADDRINUSE" ? ". Use --bind 127.0.0.2, or other ports with --map HOST:PUBLISHED" : "");
  if (detached) say(text); else console.error(text);
  process.exitCode = signal.aborted ? 130 : 1;
}
