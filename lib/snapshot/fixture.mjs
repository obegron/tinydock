// A snapshot that is built on first use and reused until its recipe changes.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lockDisk } from "../disk.mjs";
import { knownOptions } from "../options.mjs";
import { download, image, restore, save, SAVE_OPTIONS } from "./api.mjs";
import { check, digest, runtimeCompatibility } from "./format.mjs";
import { runTests } from "./tests.mjs";
import { localPath } from "./transfer.mjs";

const build = /^[a-f0-9]{16}$/;

// Everything that needs a new build. Reading all 200 MB of the VM image for
// its digest would slow down each test process, so this uses file times.
export function fixtureKey({ key, files: own, dist, signal, log, onTiming, onSetupOutput, prepare, ...recipe }) {
  const dir = image(dist);
  const files = ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head",
    ...fs.readdirSync(path.join(dir, "rootfs/files")).sort().map(f => "rootfs/files/" + f)];
  const stats = files.map(file => {
    const { size, mtimeMs } = fs.statSync(path.join(dir, file));
    return [file, size, mtimeMs];
  });
  const options = Object.entries(recipe).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1);
  return digest(JSON.stringify([runtimeCompatibility(dir), stats, options, prepare && String(prepare), key ?? null,
    ...(own ? [own.map(file => digest(fs.readFileSync(file)))] : [])])).slice(0, 16);
}

export function fixture(dir, options = {}) {
  knownOptions("fixture", options, ["key", "files", ...SAVE_OPTIONS]);
  const root = localPath(dir);
  let current;

  function ready() {
    // Tests in this process share one build. A failed one can be tried again.
    current ??= open().catch(error => { current = undefined; throw error; });
    return current;
  }

  async function open() {
    const { signal, log = message => console.error(`[${path.basename(root)}] ${message}`) } = options;
    await download(options.dist, options.log);
    const name = fixtureKey(options), snapshot = path.join(root, name);
    const exists = () => fs.existsSync(path.join(snapshot, "manifest.json"));
    if (exists()) return snapshot;
    // Test runners start several processes. One builds, the others wait.
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(root, "lock"), "a", 0o600);
    let lock;
    try {
      for (let waited = false; !lock; waited = true) {
        lock = await lockDisk({ fd, path: root }).catch(error => { if (error.code !== "EBUSY") throw error; });
        if (lock) break;
        if (!waited) log("Waiting for another process to build this fixture");
        await sleep(250, undefined, { signal });
      }
      if (exists()) return snapshot;
      const old = fs.readdirSync(root).filter(entry => build.test(entry));
      log(old.length ? "The fixture changed. Building it again" : "Building the fixture for its first use");
      // It can be large and holds guest memory. Keep it out of the repository.
      fs.writeFileSync(path.join(root, ".gitignore"), "*\n");
      const { key, files, ...recipe } = options;
      await save(snapshot, { title: path.basename(root), onSetupOutput: options.log ? undefined : text => process.stderr.write(text), ...recipe, log });
      for (const entry of old) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
      return snapshot;
    } finally {
      lock?.close();
      fs.closeSync(fd);
    }
  }

  return {
    // Builds if needed and returns the snapshot directory.
    ready,
    // Runs a command, such as [ "node", "--test" ], with DOCKER_HOST set to a fresh copy.
    async test(argv, testOptions = {}) { return runTests(await ready(), argv, { dist: options.dist, ...testOptions }); },
    // Tests can run at the same time, so ports come from vm.endpoint.
    async restore(restoreOptions = {}) {
      const { autoForward = !!restoreOptions.map?.length } = restoreOptions;
      return restore(await ready(), { dist: options.dist, ...restoreOptions, autoForward });
    },
  };
}
