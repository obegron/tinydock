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
// The folder of a build under way, for its new disk. Nothing else has such a name.
const WORK = ".tinydock-build-", work = /^\.tinydock-build-\w{6}$/;
const HOUR = 3600000;
// Also of a file that does not exist yet
const realPath = file => { const full = path.resolve(file); try { return fs.realpathSync(full); } catch { return full; } };

// Everything that needs a new build. Reading all 200 MB of the VM image for
// its digest would slow down each test process, so this uses file times.
export function fixtureKey({ key, files: own, dist, signal, log, onTiming, onSetupOutput, prepare, ...recipe }) {
  const dir = image(dist);
  const stats = imageFiles(dir).map(file => {
    const { size, mtimeMs } = fs.statSync(path.join(dir, file));
    return [file, size, mtimeMs];
  });
  const options = Object.entries(recipe).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1);
  return digest(JSON.stringify([runtimeCompatibility(dir), stats, options, typeof prepare === "function" ? { code: String(prepare) } : prepare ?? null, key ?? null,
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
    touch(snapshot);
    return snapshot;
  }
  // Another process with another recipe leaves a build alone that was in use in the last hour.
  const touch = snapshot => { const now = new Date(); try { fs.utimesSync(snapshot, now, now); } catch {} };
  async function using(run) {
    const snapshot = await ready(), timer = setInterval(touch, HOUR / 6, snapshot).unref(), stop = () => clearInterval(timer);
    let result;
    try { result = await run(snapshot); } catch (error) { stop(); throw error; }
    if (result?.closed) result.closed.then(stop, stop); else stop();
    return result;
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
      const { key, files, ...recipe } = options;
      // What is removed here must not be the user's own disk.
      const given = recipe.disk !== undefined && path.relative(fs.realpathSync(root), realPath(recipe.disk)).split(path.sep)[0];
      if (given && [build, left, work].some(name => name.test(given))) throw new TypeError(`disk: ${recipe.disk} is in a folder that the fixture makes and removes itself. Keep it elsewhere`);
      for (const entry of fs.readdirSync(root)) if (left.test(entry) || work.test(entry)) fs.rmSync(path.join(root, entry), { recursive: true, force: true });
      const old = fs.readdirSync(root).filter(entry => build.test(entry));
      log(old.length ? "The fixture changed. Building it again" : "Building the fixture for its first use");
      // It can be large and holds guest memory. Keep it out of the repository.
      fs.writeFileSync(path.join(root, ".gitignore"), "*\n");
      // The snapshot has its own copy of the disk, and a later build must not begin with what the
      // setup has written. So a new disk is made here, where nobody else uses it. One that exists is the user's own.
      const own = recipe.disk !== undefined && !fs.existsSync(recipe.disk) ? fs.mkdtempSync(path.join(root, WORK)) : undefined;
      if (own) recipe.disk = path.join(own, "disk.img");
      try { await vms.save(snapshot, { title: path.basename(root), onSetupOutput: options.log ? undefined : text => process.stderr.write(text), ...recipe, log }); }
      finally { if (own) fs.rmSync(own, { recursive: true, force: true }); }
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
    async test(argv, testOptions = {}) { return using(snapshot => runTests(snapshot, argv, { dist: options.dist, ...testOptions })); },
    // Tests can run at the same time, so ports come from vm.endpoint.
    async restore(restoreOptions = {}) {
      const { autoForward = !!restoreOptions.map?.length } = restoreOptions;
      return using(snapshot => vms.restore(snapshot, { dist: options.dist, ...restoreOptions, autoForward }));
    },
  };
}
