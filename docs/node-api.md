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

## Snapshot timings and setup progress

Use `--timings` with `snapshot save`, `restore` or `test`. Each timing line
on stderr starts with `[timing] ` followed by a JSON object. Normal log
lines can appear between events. Standard output stays available for
guest output and Docker connection details.

```sh
tinydock snapshot save ./prepared --timings --setup-timeout-ms 900000 \
  --exec 'td_progress preparing
          echo hello >/tmp/marker
          td_progress prepared'
tinydock snapshot restore ./prepared --timings --exec 'cat /tmp/marker'
```

In Node, pass `onTiming` to `save`, `restore` or `runTests`. The timer starts
at the save or restore call. The restore timeline ends before a separate
guest command or host test process runs. Use `waitForReady` to include a
specific readiness check in startup.

```js
import { restore } from "tinydock";

const vm = await restore("./prepared", {
  onTiming({ phase, status, durationMs, elapsedMs }) {
    if (status === "done") console.error(phase, durationMs, elapsedMs);
  },
  waitForReady: ({ exec }) => exec("test -f /tmp/marker"),
});
await vm.close();
```

Events include `operation` (save or restore), `phase`, `status`, milliseconds
in the current phase (`durationMs`) and milliseconds since the operation
started (`elapsedMs`). Each phase emits `start`, then `done` or `error`.
Long phases emit `progress` about every ten seconds while the host event
loop is responsive. Keep the callback short. Tinydock ignores callback
errors and does not await returned promises.

- Save separates preparation, relay startup, boot, image download and
  archive assembly, guest image import, setup, capture and shutdown.
- Restore separates preparation and compatibility checks, relay startup,
  worker startup, decoding, resumption, guest clock sync, network readiness,
  Docker API readiness and port forwarding. Clock sync includes guest
  network setup. The network phase waits for the relay to learn the IP.
  The relay phase measures the fork.
  The child starts concurrently with the worker and any remaining wait
  for its bound WebSocket port is included in resume.
  Phases that do not apply are omitted.
- `waitForReady({ dockerHost, exec, signal })` runs once after restore and
  optional forwarding. Resolve on readiness or throw to fail startup.
  Tinydock closes the VM on failure. The `application-ready` phase has a
  two-minute deadline. Pass the supplied signal to host operations so
  they stop on cancellation or shutdown.

On a successful `decode` phase, the `done` event includes a `decode` object.
Read it from `onTiming` or the same JSON line on stderr. The worker collects
the breakdown only when timing is enabled. It sends a single summary for
the entire snapshot.

| Field | What it measures |
| --- | --- |
| `decode.durationMs` | Elapsed time in the worker. The outer phase duration also reflects message delivery and scheduling. |
| `decode.partsMs.read` | Reads and input buffer allocation, including time served from the filesystem cache. |
| `storedHash`, `chunkHash`, `stateHash`, `ramHash` in `partsMs` | Hashing stored bytes, decoded pack chunks, serialized state and restored RAM respectively. |
| `stateDecompress`, `ramDecompress` | Synchronous Zstandard decompression of state and packed RAM respectively. |
| `stateWait` | Time starting the state worker and waiting for it after RAM restore. For native v3 snapshots with a recorded state size of at least 32 MiB and multiple available CPUs, the worker handles state reads, decompression and both checksums. Only RAM contributes to `read` and `storedHash` in this case. |
| `ramWait` | Time waiting for native RAM frames. Decompression on the thread pool overlaps other intervals, so this measures only the wait visible to the VM worker. |
| `ramHashWait` | Time spent handing frames to the SHA-256 worker, waiting for queue space and collecting the final digest. Replaces `ramHash` for native v3 heaps of at least 64 MiB when Node reports multiple available CPUs. |
| `allocate`, `stateCopy`, `ramCompare`, `ramCopy` | Heap allocation, packed state assembly, RAM comparison and writes. |
| `deserialize`, `other` | V8 state deserialization and validation (`deserialize`) and remaining bookkeeping (`other`). |
| `decode.copiedBytes`, `decode.skippedBytes` | RAM bytes written or skipped because the whole frame or chunk already matched. Their sum is the heap size. |

The worker accumulates non-overlapping elapsed times across frames and
chunks. A part can include nearby loop or validation work and time spent
descheduled. Parts that did not run are absent. Rounding can cause small
differences between the sum of the parts and the total. Skipping a write
still includes the decoded bytes in the required integrity checks.

The save option `setupTimeoutMs` sets the guest setup deadline. It requires
`exec` and accepts integer milliseconds from 1 to 2147483647. The default
is 600000. Image loading has a separate deadline. In setup scripts,
`td_progress LABEL` emits a progress event with a `marker` field. Use 1–64
ASCII letters, digits, periods, underscores or hyphens. Other labels are
ignored. A timeout identifies the phase, duration and last valid setup
marker. **Keep secrets out of markers.** Timing records exclude command
text and captured output. Ordinary command output and errors are separate.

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

### Warm PostgreSQL connections

PostgreSQL starts a backend process for each connection. Under emulation
that takes about 100 ms, and its exit later costs about 80 ms more. With
`warm`, the snapshot keeps backends that are already started, so a
restored guest can hand them out at once.

```js
import postgres from "postgres";

await save("./pg", {
  docker: true,
  pull: "postgres:14-alpine",
  exec: `docker run -d --name pg -e POSTGRES_PASSWORD=test -p 25432:5432 postgres:14-alpine
until docker exec pg pg_isready -q -h 127.0.0.1; do sleep 1; done`,
  warm: {
    port: 25432,        // VM port the database container publishes
    connections: 4,     // idle backends per client startup packet
    async learn({ host, port }) {
      // Connect once with each client your tests use.
      const sql = postgres({ host, port, username: "postgres", password: "test" });
      await sql`select 1`;
      await sql.end();
    },
  },
});
```

`warm` also takes an array of up to 8 entries, one per published port.
Restore needs no extra options. Forwards for that container's port go
through `tdwarm`, a small proxy in the guest. Other containers and later
replacements on the same port use the normal path.

Clients see a normal PostgreSQL server:

- `tdwarm` authenticates each client with SCRAM-SHA-256 against the role's
  stored password and the `pg_hba.conf` rule the server would apply. Wrong
  passwords fail with the server's usual error.
- A client then gets an unused backend started with byte-for-byte the same
  startup packet. If none is left, or its startup parameters differ, a
  backend is opened for it after authentication. Each backend serves one
  client, so session settings, `RESET ALL` and query cancellation work as
  they do on a direct connection.
- SSL and GSS requests, other authentication methods, roles without a SCRAM
  password and replication connections pass through to the server
  unchanged.

`learn` must connect with exactly the clients you will use. Use the
same library, version and connection options, such as `application_name`.
Warming needs a superuser role, to read `pg_authid` and
`pg_hba_file_rules`, and `trust` authentication on the container's loopback
interface. The official image provides both. Backends report 127.0.0.1 as
their client address. Each warm backend adds a few MiB of guest memory to
the snapshot.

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
