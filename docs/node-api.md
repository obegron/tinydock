# The Node.js API (experimental)

Use Node.js 22.15 or newer, and `npm install --save-dev tinydock`. The package has TypeScript
types. Until version 1.0, names and options can change.

## Start a VM

```js
import { start } from "tinydock";

const vm = await start({ share: "." });
try {
  execFileSync("docker", ["compose", "up", "-d", "--wait"], { env: { ...process.env, DOCKER_HOST: vm.dockerHost } });
  const { host, port } = await vm.endpoint("shop-web-1", 80);
  await vm.checkpoint();
  // ... tests, with await vm.reset() between them
} finally {
  await vm.close();
}
```

- Options: `docker` (default `true`), `mem` in MiB, `disk`, `diskSize`, `share`, `network`, `mock`, `jit`, `name`,
  `bind`, `port` (default: a free one), `log(message)` and `signal`. They mean the same as for the
  `tinydock` command.
- `vm.exec(script)` runs a shell script as root in the VM and returns its output. If it fails, the
  error has `exitCode` and `output`.
- `vm.endpoint(container, port)` opens a free port on this computer for a published port.
- `vm.checkpoint()`, `vm.reset()`, `vm.pause()`, `vm.resume()` and `vm.clock("+3d")` work like the commands with these
  names, and `vm.close()` stops the VM. `await using vm = await start()` does that by itself.
- The VM has a process of its own, and ends with your program. `tinydock list`, `exec` and `inspect`
  see it, so you can look into a test that hangs.
- The first call downloads the VM image and the emulator.

## A terminal in your own page

`openTerminal` opens a shell in a VM that runs already, also one that another process has started. It is a stream:
read what the terminal shows, and write the keys. Here with xterm.js on the other end of a WebSocket:

```js
import { openTerminal } from "tinydock";

const terminal = await openTerminal({ vm: "shop", columns: 100, rows: 30 });
terminal.on("data", data => socket.send(data));   // bytes, for xterm.write(new Uint8Array(data))
socket.on("message", keys => terminal.write(keys));
socket.on("close", () => terminal.destroy());     // ends the shell too
terminal.resize(120, 40);
await terminal.exited;                            // the exit code
```

`command` runs something else than a shell. Whoever reaches such a page is root in the VM, so let it listen on
127.0.0.1 only, and check the `Origin` of its WebSockets: other web pages can open those too.

## Before you use snapshots


Only restore trusted, disposable snapshots. They contain guest memory,
credentials and random state. Commands run as root in the guest. Keep the
same Node version, platform, architecture, VM image and emulator for save
and restore. The first call downloads the VM image and the emulator. Pass `dist` or set `TINYDOCK_DIST` to
choose a specific image directory. Set `TINYDOCK_BOCHS_DIR` to use a local
Bochs build.

## Save once and restore for each test

Run this setup once with a new directory. The capture stops the guest.

```js
import { save, alias } from "tinydock/snapshot";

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
  The logical ID is different from a cached revision digest. `mem` sets the
  guest RAM in MiB, up to 3072 (default 1536, or 256 with `docker: false`).
  A restore keeps the saved size.
- `save` and `restore` translate the guest code that runs most. `jit: false` turns
  it off for one VM, like `tinydock --no-jit`, and `TINYDOCK_JIT=0` for all. Restored VMs of one process share what they
  translated, which helps when short VMs follow each other. Shared code is about
  4% slower in itself, so set `shareJit: false` for a single VM that runs long.
- `save` and `restore` with `network` limit what a Docker VM can reach, like
  `tinydock --network`: `network: "none"` or `network: "pypi.org:443,*.example.com:443"`.
  It is not saved in the snapshot.
- `restore` with `keepMemory: true` keeps the unpacked memory of the snapshot for
  later restores, on Linux, also in other processes of the same user that set it. The first one unpacks it, and those
  that start meanwhile wait for that. With 8 processes that each restored a small
  PostgreSQL, a restore took 1.1 s instead of 2.7 s, and a job a third less CPU. A single restore gets about 0.1 s slower.
  There is one copy for all. It needs as much memory as the snapshot has unpacked, 0.9 GB
  for this PostgreSQL, until a minute after the last VM of each process. It is never in a file with a name, and
  goes away with the last process, also after a crash. `snapshot test --each`
  does this by itself.
- When several VMs start at once in your own program, set the environment variable
  `UV_THREADPOOL_SIZE` to the number of cores before you start Node. By default, 4
  threads load the memory of all of them. The `tinydock snapshot` commands do this
  by themselves.
- `save` with `disk: FILE` keeps Docker's data on a disk
  image instead of in RAM, for data that does not fit there. The file is
  created if new (`diskSize`, default `"20G"`), or continues from an earlier
  `--disk` run. For a `fixture`, a file that does not exist only means "with a disk": it makes that in its own folder and removes it afterwards, as the snapshot has its own copy. See [Snapshots with a disk](#snapshots-with-a-disk).
- `save` with `prepare` runs a host function against the VM's Docker before the
  capture. See [Start with the containers already running](#start-with-the-containers-already-running).
- `restore(ref, options)` accepts a directory, `@name`, or a full cached
  revision digest. For a pack directory, also pass `{ packDigest: revision }`.
- `vm.exec(script)` returns untrimmed text. A nonzero exit rejects with
  `error.exitCode` and `error.output`. You can still run another command.
- `await vm.checkpoint()` remembers the VM as it is now, and `await vm.reset()`
  goes back to that, as often as you like, in about 0.25 s for a small PostgreSQL.
  With names there can be several: `vm.checkpoint("clean")` and `vm.reset("clean")`.
  `vm.reset(undefined, { clock: true })` also takes the clock back.
  Endpoints and ports stay the same. Connections to the VM end both times, so close
  database clients before and connect again after. A command that `vm.exec`
  still runs is an error for a checkpoint, and a reset ends it. See
  [Go back to a checkpoint](snapshots.md#go-back-to-a-checkpoint).
- `await vm.close()` stops the guest and waits for the relay to exit. You
  can call it more than once. Use `try/finally`, a test cleanup hook or
  `await using` on runtimes that support it.
- Both operations accept `signal` and an optional `log(message)` callback.
  Aborting the signal cancels startup or closes a restored guest, including
  pending commands. Use `await vm.closed` to wait for automatic cleanup
  and read the shutdown reason. A command timeout also ends the VM.
  Diagnostic callback failures are ignored.

## A server for each test

Describe a server once. The first test run starts it in a VM and saves it
while it runs. Every test then gets its own copy:

```js
import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { fixture } from "tinydock";

const postgres = fixture("./.tinydock/postgres", {
  pull: "postgres:17-alpine",
  exec: `set -e
    docker run -d --name db -e POSTGRES_PASSWORD=secret -p 5432:5432 postgres:17-alpine
    until docker exec db pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done
    docker exec db psql -U postgres -c 'create table users(name text)'`,
});

async function database(t) {
  const vm = await postgres.restore();
  const db = new pg.Client({ ...await vm.endpoint("db", 5432), user: "postgres", password: "secret" });
  t.after(async () => { await db.end(); await vm.close(); });
  await db.connect();
  return db;
}

test("starts empty", async t => {
  const db = await database(t);
  await db.query("insert into users values ('ada')");
  assert.equal((await db.query("select * from users")).rowCount, 1);
});
```

Nothing needs to be cleaned up in the database, and tests can run at the same
time.

- `fixture(dir, options)` takes the options of `save`. It builds again when they
  change, or the Node version, the VM image or the emulator, and then removes
  older builds that no test has used for an hour. Values that a `prepare` function uses from outside are not
  seen: list them in `key`, or files in `files`. A newer image behind the same tag is not seen
  either: delete the directory to build again.
- The first build can take minutes, longer than many test timeouts. Call
  `await postgres.ready()` in a global setup to build it before the tests.
  When several test processes need a fixture, one builds it and the others wait.
- A server that has just started can still be slow at its first real work,
  above all in Java. Let `exec` do some of it before the save. A test that
  indexes and searches one document in a restored Elasticsearch took 104 s, and
  21 s after the setup had done the same with three other documents.
- Progress goes to stderr. Pass `log` to change that, and `onSetupOutput` to
  see what `exec` prints.
- The directory holds guest memory with its secrets. It gets a `.gitignore`.
- `fixture.restore(options)` takes the options of `restore`, with `autoForward`
  off unless you pass `map`.
- `vm.endpoint(container, port)` returns `{ host, port }` on this computer for
  a TCP port inside a running container. The container must publish the port.
  Each VM gets a free port, so tests do not have to agree on one.
- Unless `autoForward` is `false`, a plain `restore` also opens the saved containers'
  ports under their own numbers. It fails if one is in use, for example by
  another VM from the same snapshot.
- Close clients before the VM. `node:test` runs `t.after` hooks in the order
  they were added, so use one hook for both.

With this PostgreSQL snapshot a connected client was ready 0.7 s after the
test began, or 1.5 s when three VMs started at once. Each VM uses one CPU
core, and memory for the guest RAM it touches.

## Snapshots with a disk

```sh
tinydock snapshot save ./db --mem 3072 --disk ./data.img \
  --setup-timeout-ms 1800000 --exec 'docker start db && ./wait-until-ready'
tinydock snapshot restore ./db
```

The setup writes to the disk image as a normal `--disk` run does. The save
then copies the image into the snapshot, without its empty parts and with a
SHA-256 for every 256 KiB. Btrfs, XFS and APFS can share the data instead of
storing it twice.

- A restore never writes to the snapshot or the original image. Its disk
  changes stay in this computer's RAM, outside the guest's, and are gone when
  it closes. Several restores can use one snapshot at the same time.
- Each block is checked when the guest first reads it, so a restore does not
  wait for the whole disk. A damaged block gives the guest a read error and a
  log line. `snapshot verify` checks everything.
- `pack`, `push`, `encrypt` and `copy` refuse these snapshots. Copy the
  directory with a tool that keeps sparse files, such as `cp --sparse=always`.

Slow servers gain the most. A Db2 11.5 container took an hour to unpack and
set up in a 3 GiB VM. Restored from its snapshot, it was ready for a Java
program on this computer in 2 s. The first connection then took 3–5 s, later
ones 0.1–0.2 s, and inserting 100 rows 0.1–0.3 s. Run some queries before the
save, and `db2 activate db`: without that, the first connection took 13–33 s
in an earlier test.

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
  network setup. Binding the private Docker API listener runs concurrently
  with clock sync. The network phase waits for the relay to learn the IP.
  With explicit port mappings, `docker-api` includes the live container
  list request. `port-forwarding` covers checking that list, binding the
  application ports and starting the event watcher.
  Preparation checks the host runtime and emulator. Native format 3 restores
  verify the guest image during decode, before state deserialization.
  Packed and legacy restores verify the image during preparation.
  The relay phase measures the fork.
  The child starts concurrently with the worker and any remaining wait
  for its bound WebSocket port is included in resume.
  Phases that do not apply are omitted.
- `waitForReady({ dockerHost, exec, signal })` runs once after restore and
  optional forwarding. Resolve on readiness or throw to fail startup.
  Tinydock closes the VM on failure. The `application-ready` phase has a
  two-minute deadline. Pass the supplied signal to host operations so
  they stop on cancellation or shutdown.

The `guest-clock` phase uses the running guest agent to sync time directly
when the snapshot records support for it. On the default Docker network,
the agent checks DNS, MTU and the default route before announcing the
guest IP with ARP. Older snapshots, custom network settings and failed
agent checks use the shell recovery path, which supports DHCP renewal.
The relay must still learn the expected IP before the launcher probes Docker.

To use direct resume, capture a new snapshot with the updated guest image
and launcher. Keep the matching image for older snapshots. The launcher
verifies the image digest, so rebuilding the guest in place can leave an
older snapshot without its required image.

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
| `stateWait` | Time starting the state worker and waiting for it after RAM restore. For native v3 restores on multiple CPUs, the worker checks the stored state, overlaps image verification with decompression, and checks the raw state digest. The worker’s reads and hashing are excluded from `read` and `storedHash`. |
| `ramWait` | Time the VM waits for native RAM frames and final verification. For native v3 memory blobs of at least 128 MiB on four or more available CPUs, a separate worker reads, hashes and decompresses frames. Its reads and hashing are also excluded from `read` and `storedHash`. |
| `ramHashWait` | Time spent handing frames to the SHA-256 worker, waiting for queue space and collecting the final digest. Replaces `ramHash` for native v3 heaps of at least 64 MiB when Node reports multiple available CPUs. |
| `allocate`, `stateCopy`, `ramCompare`, `ramCopy` | Heap allocation, packed state assembly, RAM comparison and writes. |
| `deserialize`, `other` | V8 state deserialization and validation (`deserialize`) and remaining bookkeeping (`other`). |
| `decode.copiedBytes`, `decode.skippedBytes` | RAM bytes written or skipped because the whole frame or chunk already matched. Their sum is the heap size. |

The worker accumulates non-overlapping elapsed times across frames and
chunks. A part can include nearby loop or validation work and time spent
descheduled. Parts that did not run are absent. Rounding can cause small
differences between the sum of the parts and the total. Skipping a write
still includes the block in the required integrity checks. New captures
use [block checksums](oci-snapshots.md#native-format-3). An exact match
with the compressed encoding of a full zero block lets the native reader
reuse its digest without decompressing the same bytes again.

On Linux, `ramCopy` includes time spent allocating physical pages for new
WASM memory. With at least eight available CPUs and a native `v8-zstd-v2`
memory blob of at least 128 MiB, the VM can write half a block while a
thread prepares the other half using `/dev/zero`. If that device cannot
be opened, the VM copies blocks directly. Both paths write all bytes of
each changed block from the verified snapshot stream.

The save option `setupTimeoutMs` sets the guest setup deadline. It requires
`exec` or `prepare` and accepts integer milliseconds from 1 to 2147483647. The
default is 600000 for `exec`, and no limit for `prepare`. Image loading has a separate deadline. In setup scripts,
`td_progress LABEL` emits a progress event with a `marker` field. Use 1–64
ASCII letters, digits, periods, underscores or hyphens. Other labels are
ignored. A timeout identifies the phase, duration and last valid setup
marker. **Keep secrets out of markers.** Timing records exclude command
text and captured output. Ordinary command output and errors are separate.

`onSetupOutput(text)` receives the setup's output about once a second while
it runs. The resolved `output` still holds all of it. `snapshot save` prints
it to stderr. After a timeout, the error's `output` and message hold the last
part. The output can contain secrets that the setup prints.

## Docker guests

Right before a Docker snapshot is saved, Linux clears its free memory once, which leaves out most
old data of image imports. That takes about 2 seconds, or 5 with 3 GiB. Snapshots from before v0.27.0
boot with `init_on_free=1` instead, and keep clearing all that they free after a restore.
Freed parts of memory that is still in use, and cached files, are not cleared.
Snapshots still contain live data and may contain secrets.

```js
import { save, restore } from "tinydock";

const saved = await save("./docker-ready");
const vm = await restore(saved.path);
try {
  const response = await fetch(vm.dockerHost.replace("tcp:", "http:") + "/_ping");
  console.log(await response.text()); // OK
} finally {
  await vm.close();
}
```

Set `pull` to one public image name to
load it before `exec`. For a guest prepared with the
[PostgreSQL example](../tools/snapshot-probe.md#postgresql-example),
use `restore("./pg", { map: ["5432:25432"] })`. Mappings use host port
first, then the Docker-published VM port. Set `autoForward: false` to
disable container port forwarding and keep only the Docker API.

`vm.dockerHost` is the loopback Docker API endpoint, or `undefined` for an
Alpine-only guest. Pass it to your client or set `DOCKER_HOST` in a child
process. The library leaves your environment and signal handlers alone.
When restore resolves, Docker has answered `GET /containers/json` for
explicit mappings or `GET /_ping` otherwise. Tinydock checks the live
list for missing ports and conflicts before binding mapped ports.
For a service that was ready at capture, you can make the first request immediately
and handle any startup errors in the client. If callers need a readiness
guarantee before they receive the VM, supply `waitForReady`. This works
for any service. For example, with an HTTP server published on VM port 80,

```js
const web = await restore("./web", {
  map: ["8080:80"],
  async waitForReady({ signal }) {
    const response = await fetch("http://127.0.0.1:8080/health", { method: "HEAD", signal });
    if (!response.ok) throw new Error(`Health check failed (${response.status})`);
  },
});
try {
  // Use the service on localhost:8080.
} finally {
  await web.close();
}
```

The callback runs once. Include retry logic there if the service needs time
to start. Omitting it skips only the application check. Tinydock still
verifies the snapshot and waits for Docker and explicit port mappings.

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

A complete example for Node.js is in [Testcontainers](testcontainers.md).

Install Testcontainers in your application as usual. Prepare a Docker guest
once. For example, preload the image your tests use, then run an existing
suite against a fresh copy of the guest each time.

```sh
tinydock snapshot save ./docker-ready --pull redis:7-alpine
tinydock snapshot alias tests ./docker-ready
tinydock snapshot test @tests -- node --test
```

Everything after `--` is a host executable and its arguments. The runner
passes them directly to the child process, inherits the terminal and returns
the suite's exit status. Only run host commands you trust. Use
`restore --exec` for commands inside the guest.

The same runner is available from Node.js.

```js
import { runTests } from "tinydock/snapshot";

process.exitCode = await runTests("@tests", [process.execPath, "--test"], {
  signal: AbortSignal.timeout(300_000),
});
```

Each call restores a VM, waits for Docker, then starts a fresh process so
Testcontainers can discover the new endpoint. The runner sets `DOCKER_HOST`,
the guest Docker socket and, for Testcontainers for Java, the strategy that
uses `DOCKER_HOST` for that process. Java otherwise prefers the strategy saved
in `~/.testcontainers.properties`, often the local Docker socket.
It leaves the parent's environment unchanged. It rejects a conflicting
`tc.host` in `~/.testcontainers.properties`. Avoid custom runtime discovery
settings that could select another Docker daemon.

Options include `cwd`, extra `env` variables and the restore options above.
Port forwarding must stay enabled. Use `container.getHost()` and
`container.getMappedPort(port)` for new containers. The `map` option
only remaps ports that were already published in the saved guest.

A failed test returns a nonzero exit code. Startup errors, VM failure and
cancellation reject the promise. In each case the runner closes the VM.
VMs restored from one snapshot publish the same host ports. To run suites in
parallel on Linux, give each its own local address with `--bind 127.0.0.2`,
`--bind 127.0.0.3` and so on (`bind` in the API). Elsewhere, run them one
after another. A test that pulls from a registry inside the VM through
`127.0.0.1` needs the default address.
New Docker captures use the regular launcher's 20000–29999 guest port range.
Existing captures keep their original range. If Ryuk cannot connect, check
whether the forwarded port is already in use on the host.

### Run test files at the same time

Give each test file a VM of its own, and run several at once:

```sh
tinydock snapshot test @tests --each 'test/**/*.test.mjs' -- node --test {}
```

The command runs once for every matching file. `{}` is the file. Without it,
the file becomes the last argument. Quote the pattern so that tinydock expands
it, and repeat `--each` for more patterns. From Node.js, pass a list:

```js
process.exitCode = await runTests("@tests", [process.execPath, "--test"], {
  files: ["test/orders.test.mjs", "test/users.test.mjs"],
});
```

- `--jobs N` (`jobs`) sets how many VMs run at once. The default is half the
  CPU cores, or fewer if free memory would not hold that many VMs.
- Each VM has its own loopback address, so files can publish the same ports.
  Connect to the host in `DOCKER_HOST`, or `container.getHost()`, and not to
  `localhost`. Where only `127.0.0.1` works, as on macOS, the files run one
  after another. `--bind` and `--map` cannot be combined with `--each`.
- A file's output is printed when it ends. The exit code is 1 if any file
  failed. The other files still run.

Six small files that each start a container took 54 s one at a time and 11 s
together, on a computer with 16 cores.

### Start with the containers already running

A server that takes minutes to start in the VM can be started once, by the
test itself, and saved while it runs. Mark the container for reuse and do not
stop it at the end of the test:

```java
static final RabbitMQContainer rabbit =
    new RabbitMQContainer("rabbitmq:3.13-alpine").withReuse(true);
```

```sh
tinydock snapshot save ./rabbit -- mvn test -Dtest=RabbitMqTest
tinydock snapshot test ./rabbit -- mvn test -Dtest=RabbitMqTest
```

`save` runs the command after `--` on the host against the VM's Docker, then
saves the VM. The save fails if the command does. `test` restores the VM, and
Testcontainers finds the running container by its settings. A container with
other settings is started as usual. Both commands set
`TESTCONTAINERS_REUSE_ENABLE=true`, which only affects containers that ask for
reuse. Each run starts from the saved data, so tests do not see each other's
changes.

What the command did while saving is part of that data. If the test creates a
topic or table with a fixed name, it already exists in later runs. Use a unique
name, or save with a command that only starts the containers.

With Testcontainers for Java 1.20.1, RabbitMQ took 233 s to start in the VM
and 1.3 s from the snapshot, in each of three runs.

From Node.js, pass `prepare: ["node", "start.js"]` to `save` or `fixture`. The command
gets the same settings as with `--`. Or pass a function, `prepare: async ({ dockerHost, exec, signal }) => { ... }`,
which has to set `TESTCONTAINERS_REUSE_ENABLE` itself. Close your connections to the containers before it returns.

The runner turns Ryuk off, because the VM is thrown away with everything a test
leaves behind, and Ryuk takes about 8 s to start in it. Set
`TESTCONTAINERS_RYUK_DISABLED=false` to keep it. Missing images
are pulled inside the guest and need registry access. Host bind mounts refer
to paths in the guest. The integration probe preloads Ryuk and builds a
small TCP echo image from the guest's own BusyBox. From the repository,
run `bash tools/testcontainers-probe.sh` to check a real Testcontainers
11.14.0 container, its guest-side identity and its forwarded port.
