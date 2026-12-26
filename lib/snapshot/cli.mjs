// Experimental RAM-only snapshots. Only restore trusted, locally created state.
import { globSync } from "node:fs";
import { checkEmulator, distOptions, localDist, resolveBochs, resolveDist } from "../dist.mjs";
import { checkConfig, hostCommand } from "./tests.mjs";
import { save, restore as restoreVM, runTests, alias, aliases, unalias } from "./index.mjs";
import { localPath, pinnedSource, packedTransfer, storageCommand } from "./transfer.mjs";
import { cacheCommand } from "./cache.mjs";
import { didYouMean } from "../cli.mjs";
import { describeError } from "../proxy-env.mjs";
import { parseArgs } from "node:util";
import { validHash } from "./format.mjs";

const options = {
  json: { type: "boolean" },
  timings: { type: "boolean" }, "setup-timeout-ms": { type: "string" },
  each: { type: "string", multiple: true }, jobs: { type: "string" },
  bind: { type: "string" }, disk: { type: "string" }, "disk-size": { type: "string" },
  "key-file": { type: "string" }, "new-key-file": { type: "string" }, digest: { type: "string" },
  dist: { type: "string" },
  "pack-dir": { type: "string" }, reupload: { type: "boolean" },
  "pack-digest": { type: "string" }, base: { type: "string" }, "base-digest": { type: "string" },
  title: { type: "string" }, network: { type: "string" }, mem: { type: "string" }, jit: { type: "boolean" },
  publish: { type: "string", short: "p", multiple: true, default: [] },
  pull: { type: "string" }, docker: { type: "boolean" }, exec: { type: "string" }, help: { type: "boolean", short: "h" },
};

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
  usageError(error.message);
}
const { values, positionals } = args;
const [action, dir] = positionals;
const restore = action === "restore" || action === "test";
const runtime = restore || action === "save";
const packDigest = values["pack-digest"];
const packDir = values["pack-dir"];
const baseDigest = values["base-digest"];
const count = { "push-encrypted": 3, "pull-encrypted": 3, keygen: 2, rekey: 3, encrypt: 3, decrypt: 3, test: 2, alias: 3, aliases: 1, unalias: 2, pack: 3, cache: { ls: 2, du: 2, rm: 3 }[dir], inspect: 2, verify: 2, copy: 3, push: 3, pull: 2, save: 2, restore: 2 };
const invalid = !runtime && (values.docker || values.exec !== undefined || values.publish.length);
const packedPull = action === "pull" && !!packDir;
const packedPush = action === "push" && !!packDigest;
const badPack = (values.reupload && !packedPush) || (packDir !== undefined && !packedPull) || (packDigest !== undefined &&
  (!["restore", "test", "inspect", "verify", "push", "alias"].includes(action) || !validHash(packDigest) ||
    (action !== "alias" && (validHash(dir) || dir?.startsWith("@")))));
const badBase = (values.base !== undefined || baseDigest !== undefined) &&
  ((action !== "pack" && !packedPull) || !values.base || validHash(values.base) || !validHash(baseDigest));
if (values.help || !action) {
  console.log(`tinydock snapshot save DIR [--title NAME] [--mem MIB] [--docker [--pull IMAGE] [--disk FILE [--disk-size SIZE]]] [--exec 'guest setup script'] [-- HOST_COMMAND [ARG ...]]
tinydock snapshot restore DIR|DIGEST|@NAME [-p HOST:VM ... | --exec 'guest command']
tinydock snapshot list [DIR ...] [--json]   where they are, what they were saved with, and if they work here
tinydock snapshot test REF [--pack-digest sha256:DIGEST] [-p HOST:VM ...] -- COMMAND [ARG ...]
tinydock snapshot test REF --each 'GLOB' [--each ...] [--jobs N] -- COMMAND [ARG ...] {}
tinydock snapshot pack DIR|DIGEST|@NAME NEW_DIR [--base PACK_DIR --base-digest sha256:DIGEST]
tinydock snapshot restore PACK_DIR --pack-digest sha256:DIGEST [-p HOST:VM ... | --exec COMMAND]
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
-p, --publish remaps a Docker-published VM port on localhost (e.g. -p 5432:25432).
--bind ADDRESS opens the published ports on another local IPv4 address (default 127.0.0.1). VMs restored
from one snapshot publish the same ports: give parallel ones 127.0.0.2, 127.0.0.3, ... (on Linux).
test runs COMMAND on the host with DOCKER_HOST set to the restored Docker VM.
test --each runs COMMAND once for every matching file, each time in a new VM and several at once.
{} is the file; without it the file is the last argument. --jobs sets how many VMs run at the
same time. The default depends on the CPU cores and the free memory.
save -- HOST_COMMAND runs a command on the host, with DOCKER_HOST set to the VM, before the capture.
Containers it leaves running are part of the snapshot, e.g. with Testcontainers withReuse(true).
--disk keeps Docker data on a disk image during save (created if new) and copies it into the snapshot.
A restored VM keeps its disk changes in RAM and never writes to the snapshot or the image.
--timings prints phase events to stderr for save, restore and test.
--setup-timeout-ms N sets the deadline of save --exec in milliseconds (default 600000), and of each --pull if longer.
A host command has no deadline unless this sets one.
Without --exec a restored Docker VM serves the API until Ctrl-C.
--jit with save, restore and test translates the guest code that runs most (see tinydock --help).
A snapshot can be saved and restored with and without it.
--network LIST with save, restore and test limits what the VM can reach, for example none or
public,*.example.com:443 (see tinydock --help). It is not saved: give it for each restore.
save, restore and test download the VM image and the emulator once if they are missing. The other commands never do.
Use --dist DIR or TINYDOCK_DIST to override the local build or cached release.
Use only trusted snapshots. The experimental format contains guest memory.`);
  process.exit(values.help ? 0 : 2);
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
if (positionals.length !== count[action]) usageError("Wrong number of arguments for " + action);
if (action === "save" && separator !== -1 && (!command.length || !values.docker)) {
  usageError("Expected snapshot save DIR --docker -- COMMAND [ARG ...]");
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
if (invalid || (restore && values.docker)) usageError("Use --docker with save, --exec with save or restore and -p with restore");
if (values.pull !== undefined && !values.docker) usageError("--pull requires save --docker");
if (values.disk !== undefined && !values.docker) usageError("--disk requires save --docker; a restore finds its own disk");
if (values["disk-size"] !== undefined && values.disk === undefined) usageError("--disk-size requires --disk");
if (values.mem !== undefined && (restore || !runtime)) usageError("--mem applies to save only; a restore keeps the saved size");
if (values.bind !== undefined && (!restore || values.exec !== undefined)) usageError("--bind requires test, or restore without --exec");
if (values.title !== undefined && action !== "save") usageError("--title requires save");
if (values.network !== undefined && !(restore || values.docker)) usageError("--network requires save --docker, restore or test");
if (values.jit && !runtime) usageError("--jit requires save, restore or test");
if (values.timings && !runtime) usageError("--timings requires save, restore or test");
if (values.each === undefined ? values.jobs !== undefined : action !== "test" || values.bind !== undefined || values.publish.length) {
  usageError("--each requires test without --bind or -p, and --jobs requires --each");
}
if (values.jobs !== undefined && !(/^[1-9]\d*$/.test(values.jobs) && Number(values.jobs) < 255)) usageError("--jobs must be an integer from 1 to 254");
const timeout = values["setup-timeout-ms"];
if (timeout !== undefined && (action !== "save" || (values.exec === undefined && !command.length) ||
  !/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2147483647)) {
  usageError("--setup-timeout-ms requires save with --exec or a host command, and an integer from 1 to 2147483647");
}

const distDir = localDist({ ...distOptions(), explicit: values.dist ?? process.env.TINYDOCK_DIST });
const started = performance.now();
const log = msg => console.error(`[${((performance.now() - started) / 1000).toFixed(3)}s] ${msg}`);
const controller = new AbortController();
const { signal } = controller;
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());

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
    const result = await pack(pinned?.dir ?? localPath(dir), localPath(dest), base, signal, pinned?.index);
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
  if (values.publish.length && (!restore || values.exec !== undefined)) {
    throw new Error("-p requires restore without --exec");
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
    process.exitCode = await runTests(dir, command, { ...common, shareJit: false, packDigest, publish: values.publish, bind: values.bind });
    return;
  }
  if (!restore) {
    const result = await save(dir, { ...common, docker: values.docker, title: values.title,
      disk: values.disk, diskSize: values["disk-size"],
      mem: values.mem === undefined ? undefined : Number(values.mem),
      pull: values.pull, exec: values.exec, prepare: command.length ? hostCommand(command) : undefined, onSetupOutput: text => process.stderr.write(text), setupTimeoutMs: timeout === undefined ? undefined : Number(timeout) });
    // Already shown live on stderr. A pipe or file still gets it on stdout.
    if (!process.stdout.isTTY) process.stdout.write(result.output);
    return;
  }
  const vm = await restoreVM(dir, { ...common, shareJit: false, packDigest, publish: values.publish, bind: values.bind,
    autoForward: values.exec === undefined });
  try {
    if (vm.dockerHost && values.exec === undefined) {
      console.log(`export DOCKER_HOST=${vm.dockerHost}`);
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
  console.error(describeError(e));
  process.exitCode = 1;
}
