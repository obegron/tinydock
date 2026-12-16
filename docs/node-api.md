# Experimental Node.js snapshot API

Use Node.js 22.15 or newer. This API is on the development branch after
v0.2.0. From a checkout run `npm ci`, then launch `node bin/tinydock.mjs`
once and exit the guest to cache the image. You can also use an existing
build in `dist/`. Save the examples as `.mjs` files in the checkout, or
install that checkout into another project with `npm install /path/to/tinydock`.

Only restore trusted, disposable snapshots. They contain guest memory,
credentials and random state. Commands run as root in the guest. Keep the
same Node version, platform, architecture, VM image and emulator for save
and restore. Image lookup works offline. Pass `dist` or set `TD_DIST` to
choose a specific directory.

## Save once and restore for each test

Run this setup once with a new directory. The capture stops the guest.

```js
import { save, alias } from "tinydock";

const saved = await save("./ready", {
  title: "Test fixture",
  exec: "echo hello >/tmp/marker",
});
await alias("demo", saved.path);
```

Each call to `restore` starts a fresh worker, including when you reuse
the same Node process. The promise resolves when the guest is ready.

```js
import test from "node:test";
import assert from "node:assert/strict";
import { restore } from "tinydock";

test("guest changes are disposable", async t => {
  const vm = await restore("@demo");
  t.after(() => vm.close());
  const output = await vm.exec("cat /tmp/marker && rm /tmp/marker");
  assert.equal(output.trim(), "hello");
});
```

- `save(dir, options)` returns `{ path, id, output }` with an absolute path,
  logical snapshot ID and setup command output. Use `path` for restoring.
  The logical ID is different from a cached revision digest.
- `restore(ref, options)` accepts a directory, `@name`, or a full cached
  revision digest. For a pack directory, also pass `{ packDigest: revision }`.
- `vm.exec(script)` returns untrimmed text. A nonzero exit rejects with
  `error.exitCode` and `error.output`. You can still run another command.
- `await vm.close()` stops the guest and waits for the relay to exit. You
  can call it more than once. Use `try/finally`, a test cleanup hook or
  `await using` on runtimes that support it.
- Both operations accept `signal` and an optional `log(message)` callback.
  Aborting the signal cancels startup or closes a restored guest, including
  pending commands. Use `await vm.closed` to wait for automatic cleanup
  and read the shutdown reason. A command timeout also ends the VM.
  Diagnostic callback failures are ignored.

## Docker guests

```js
import { save, restore } from "tinydock";

const saved = await save("./docker-ready", { docker: true });
const vm = await restore(saved.path);
try {
  const response = await fetch(vm.dockerHost.replace("tcp:", "http:") + "/_ping");
  console.log(await response.text()); // OK
} finally {
  await vm.close();
}
```

Set `pull` to one public image name when saving with `docker: true` to
load it before `exec`. For a guest prepared with the
[PostgreSQL example](../tools/snapshot-probe.md#postgresql-example),
use `restore("./pg", { publish: ["5432:25432"] })`. Mappings use host port
first, then the Docker-published VM port. Set `autoForward: false` to
disable container port forwarding and keep only the Docker API.

`vm.dockerHost` is the loopback Docker API endpoint, or `undefined` for an
Alpine-only guest. Pass it to your client or set `DOCKER_HOST` in a child
process. The library leaves your environment and signal handlers alone.
The Docker API has answered a ping when restore resolves. Wait separately
for application readiness, for example with a database query.

## Local aliases

```sh
tinydock snapshot alias demo ./ready
tinydock snapshot aliases
tinydock snapshot verify @demo
tinydock snapshot restore @demo --exec 'cat /tmp/marker'
tinydock snapshot unalias demo
```

The equivalent functions are `await alias("demo", "./ready")`,
`await aliases()` and `await unalias("demo")`. Each record contains
`{ name, dir, revision }`. Names start with a letter or digit and use
up to 64 ASCII letters, digits, dots, underscores or hyphens.

Names live under `~/.tinydock/aliases`. A native alias pins the absolute
directory and the format 3 manifest digest. You can also name an existing
cache entry or a local pack directory.

```sh
# Use a full revision from snapshot cache ls or a trusted pull.
tinydock snapshot alias cached "$CACHE_DIGEST"

# Use the revision returned by snapshot pack or a packed pull.
tinydock snapshot alias compact ./packed --pack-digest "$PACK_DIGEST"
tinydock snapshot inspect @compact
tinydock snapshot verify @compact
tinydock snapshot restore @compact --exec 'cat /tmp/marker'
```

```js
await alias("cached", cacheDigest);
await alias("compact", "./packed", { packDigest });
const vm = await restore("@compact");
try {
  console.log(await vm.exec("uptime"));
} finally {
  await vm.close();
}
```

Cache and pack entries include a `kind` field of `cache` or `pack`.
Aliasing checks metadata. Use `verify` to check payloads. Packed aliases
work with inspect, verify, restore and test. For a packed S3 transfer,
pass the directory and digest explicitly. A shared pack can retain secrets
from earlier captures.

Names cannot be overwritten. Remove a name explicitly before reassigning it.
Removing a name leaves the snapshot intact. Moving the directory or changing
the pinned metadata prevents resolution. Removing a cache entry leaves its
name in place. Pull the same revision again to use the name offline. Use
`./@demo` for a literal path.

## Testcontainers with snapshots

Install Testcontainers in your application as usual. Prepare a Docker guest
once. For example, preload the image your tests use, then run an existing
suite against a fresh copy of the guest each time.

```sh
tinydock snapshot save ./docker-ready --docker --pull redis:7-alpine
tinydock snapshot alias tests ./docker-ready
tinydock snapshot test @tests -- node --test
```

Everything after `--` is a host executable and its arguments. The runner
passes them directly to the child process, inherits the terminal and returns
the suite's exit status. Only run host commands you trust. Use
`restore --exec` for commands inside the guest.

The same runner is available from Node.js.

```js
import { runTests } from "tinydock";

process.exitCode = await runTests("@tests", [process.execPath, "--test"], {
  signal: AbortSignal.timeout(300_000),
});
```

Each call restores a VM, waits for Docker, then starts a fresh process so
Testcontainers can discover the new endpoint. The runner sets `DOCKER_HOST`,
the localhost host override and the guest Docker socket for that process.
It leaves the parent's environment unchanged. It rejects a conflicting
`tc.host` in `~/.testcontainers.properties`. Avoid custom runtime discovery
settings that could select another Docker daemon.

Options include `cwd`, extra `env` variables and the restore options above.
Port forwarding must stay enabled. Use `container.getHost()` and
`container.getMappedPort(port)` for new containers. The `publish` option
only remaps ports that were already published in the saved guest.

A failed test returns a nonzero exit code. Startup errors, VM failure and
cancellation reject the promise. In each case the runner closes the VM.
Run suites sequentially when their guests can publish the same host ports.
New Docker captures use the regular launcher's 20000–29999 guest port range.
Existing captures keep their original range. If Ryuk cannot connect, check
whether the forwarded port is already in use on the host.

The runner leaves Ryuk enabled by default. Missing images, including Ryuk,
are pulled inside the guest and need registry access. Host bind mounts refer
to paths in the guest. The integration probe preloads Ryuk and builds a
small TCP echo image from the guest's own BusyBox. From the repository,
run `bash tools/testcontainers-probe.sh` to check a real Testcontainers
11.14.0 container, its guest-side identity and its forwarded port.
