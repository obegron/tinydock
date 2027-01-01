// A snapshot that is built on first use and reused until its recipe changes.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lockDisk } from "../disk.mjs";
import { knownOptions } from "../options.mjs";
import { download, image, restore, save, SAVE_OPTIONS } from "./api.mjs";
import { imageFiles } from "../dist.mjs";
import { digest, runtimeCompatibility } from "./format.mjs";
import { runTests } from "./tests.mjs";
import { localPath } from "./transfer.mjs";

const build = /^[a-f0-9]{16}$/, left = /^[a-f0-9]{16}\.partial-/;
const HOUR = 3600000;

// Everything that needs a new build. Reading all 200 MB of the VM image for
// its digest would slow down each test process, so this uses file times.
export function fixtureKey({ key, files: own, dist, signal, log, onTiming, onSetupOutput, prepare, ...recipe }) {
  const dir = image(dist);
  const stats = imageFiles(dir).map(file => {
    const { size, mtimeMs } = fs.statSync(path.join(dir, file));
    return [file, size, mtimeMs];
  });
  const options = Object.entries(recipe).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1);
  return digest(JSON.stringify([runtimeCompatibility(dir), stats, options, prepare && String(prepare), key ?? null,
    ...(own ? [own.map(file => digest(fs.readFileSync(file)))] : [])])).slice(0, 16);
}

// vms: for tests
export function fixture(dir, options = {}, vms = { save, restore }) {
  knownOptions("fixture", options, ["key", "files", ...SAVE_OPTIONS]);
  const root = localPath(dir);
  let current;

  const complete = snapshot => fs.existsSync(path.join(snapshot, "manifest.json"));
  async function ready() {
    // Tests in this process share one build. A failed one can be tried again.
    const shared = current ??= open().catch(error => { current = undefined; throw error; });
    const snapshot = await shared;
    if (!complete(snapshot)) { // somebody has removed it
      if (current === shared) current = undefined;
      return ready();
    }
    // Another process with another recipe leaves it alone while it is in use.
    const now = new Date();
    try { fs.utimesSync(snapshot, now, now); } catch {}
    return snapshot;
  }

  // What the setup writes to the disk is in the snapshot, too. A later build must not begin
  // with it. A disk that was there before is the user's own, and stays.
  function ownDisk() {
    const note = path.join(root, "disk"), disk = options.disk === undefined ? undefined : path.resolve(options.disk);
    const remove = () => { if (fs.existsSync(note)) { fs.rmSync(fs.readFileSync(note, "utf8"), { force: true }); fs.rmSync(note); } };
    remove(); // of a build that was killed
    if (disk && !fs.existsSync(disk)) fs.writeFileSync(note, disk);
    return remove;
  }

  async function open() {
    const { signal, log = message => console.error(`[${path.basename(root)}] ${message}`) } = options;
    await download(options.dist, options.log);
    const name = fixtureKey(options), snapshot = path.join(root, name);
    if (complete(snapshot)) return snapshot;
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
      if (complete(snapshot)) return snapshot;
      for (const entry of fs.readdirSync(root)) if (left.test(entry)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
      const old = fs.readdirSync(root).filter(entry => build.test(entry));
      log(old.length ? "The fixture changed. Building it again" : "Building the fixture for its first use");
      // It can be large and holds guest memory. Keep it out of the repository.
      fs.writeFileSync(path.join(root, ".gitignore"), "*\n");
      const { key, files, ...recipe } = options;
      const removeDisk = ownDisk();
      try { await vms.save(snapshot, { title: path.basename(root), onSetupOutput: options.log ? undefined : text => process.stderr.write(text), ...recipe, log }); } finally { removeDisk(); }
      for (const entry of old) {
        const file = path.join(root, entry);
        if (Date.now() - fs.statSync(file).mtimeMs > HOUR) fs.rmSync(file, { recursive: true, force: true });
      }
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
      return vms.restore(await ready(), { dist: options.dist, ...restoreOptions, autoForward });
    },
  };
}
