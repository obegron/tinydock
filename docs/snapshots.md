# Go back and start again: checkpoints and snapshots

| | Checkpoint | Snapshot |
|---|---|---|
| What it is | The running VM, remembered in memory | A VM saved in files |
| Going back | The same VM, in about 0.2 s | A new VM, in about a second |
| Lasts | Until tinydock stops | Until you delete it |
| Several at once | No | Yes, as many VMs as you like |
| Good for | Resetting a database between tests | Tests in parallel, large apps that start slowly |

Both hold everything: containers, their data, memory and running programs.

## Go back to a checkpoint

Remember a running VM as it is now, and go back to that whenever you like. For
example, fill a database once and reset it between tests:

```sh
eval "$(tinydock --detach)"   # runs in the background
docker compose up -d     # and prepare your data
tinydock checkpoint
npm test
tinydock reset           # as after the checkpoint, in about 0.2 s
```

- Containers, their files, volumes, memory and running programs go back, also with
  `--disk`. New containers are gone, and removed ones are there again.
- `tinydock diff` lists what has changed since the checkpoint: containers, volumes, packages, files,
  firewall rules, kernel settings, mounts, listening ports and processes. `!` marks what deserves a look.
- The clock goes on, as if nothing had happened. With `tinydock reset --clock` it goes back too, to when the
  checkpoint was made.
- `DOCKER_HOST` and the published ports stay the same. Open connections to the VM
  end at a checkpoint and at a reset, so clients have to connect again.
- With names there can be several: `tinydock checkpoint clean`, later `tinydock checkpoint filled`, and
  `tinydock reset clean` goes back to the first. You can go from each to each. A further one takes only the
  memory that is different. `--list` shows them, and `--delete NAME` forgets one. `tinydock diff clean filled`
  compares two. They last until tinydock ends. Without a name, `reset` and `diff` use the one last made or gone back to.
- It needs memory on your computer: 0.3 to 0.6 GB with a small PostgreSQL, and up to
  the VM's own memory after much work, because Linux keeps files that it has read. With `--disk`, the
  old content of blocks that change is kept in a file without a name beside the image. A reset needs the same
  room once more for a moment. If it is interrupted, by a power cut for example, the next start of that disk finishes it.
- Files of a `--share` folder are on your computer and do not go back.
- With several VMs, `--vm NAME` says which one. Without it, a command is for the VM that `DOCKER_HOST`
  names, or for the only one.
- It works with at most 3 GiB of memory per VM.
- [A cluster](cluster.md#go-back-to-a-checkpoint) goes back with all its VMs together.
- For VMs from snapshots there are [`vm.checkpoint()` and `vm.reset()`](node-api.md) in Node.js.

## Keep a started Compose project

Large apps start slowly in a VM. Start them once, keep them in a snapshot, and
begin from there every time:

```sh
tinydock snapshot save ./my-app --mem 3g --disk ./my-app.img -- \
  docker compose up -d --wait
tinydock snapshot restore ./my-app
```

On a laptop with 8 cores, from the command to the first answer:

| | First start | From the snapshot |
|---|---|---|
| n8n with PostgreSQL and Redis | 10 min | 2.9 s |
| Elasticsearch 9.2 | 14 min | 2.7 s |
| WordPress with MySQL 8.4 | 3 min | 6.1 s |

- `--wait` waits for the health checks of the project. Without them it returns
  as soon as the containers run, so let a script wait for the app instead. The
  script can also log in or load data, which is then part of the snapshot.
- Use the app once before the snapshot is saved. Elasticsearch, for example,
  needs over a minute for its first document.
- `--disk` keeps Docker's data on a disk image, as the images of large apps do
  not fit in the VM's memory. These snapshots take about 2.5 GB. You can delete
  the disk image afterwards.
- Ports are the same as in the Compose file. Change one with `--map HOST:PUBLISHED`, for example `--map 9000:8080`.
- `--detach` runs the copy in the background, `--name` gives it a name for `tinydock list`, `exec` and `stop`,
  and `--port` sets the port of its Docker API.
- Every restore begins from the saved state, and changes are gone after Ctrl-C.
  To keep data, use [`tinydock --disk`](docker.md#keep-your-data).
- Folders from this computer are not available in a snapshot. Use volumes, or
  copy the files into an image.
- For several VMs, [start copies of a cluster](cluster.md#start-an-app-once-and-use-copies-of-it).
- To keep your changes too, use a [cluster with disks](cluster.md#sleep). It
  goes on where you stopped it.

## Which snapshots do I have?

```sh
tinydock snapshot list
```

It shows each snapshot that was saved on this computer, its size, the versions of tinydock,
emulator, VM image and Node.js it was saved with, and whether it works with what you have now. For one that
was copied here, give its folder: `tinydock snapshot list ./their-app`. `--json` has all details.

The page of `tinydock --web` and `--app` shows the same list under **Snapshots**. **Start** makes a new VM
from one, with its own `DOCKER_HOST`. If the ports of its containers are in use, they open on 127.0.0.2 or a
following address instead (not on macOS). Such a VM stops with the tinydock that shows the page.

VMs from snapshots with Docker are in `tinydock list`, so [`exec`, `inspect` and the others](agents.md#look-inside) work with them.

## Snapshots in detail

Each snapshot needs the exact emulator, VM image and Node.js version it was
saved with. Many updates of tinydock keep the first two. The release notes say
when you have to save your snapshots again.

Use a new directory for each save. The following commands create a file inside the
guest and read it back twice. Each restore starts from the saved state.

```sh
tinydock snapshot save ./ready --no-docker --exec 'echo hello >/tmp/marker'
tinydock snapshot verify ./ready
tinydock snapshot restore ./ready --exec 'cat /tmp/marker && rm /tmp/marker'
tinydock snapshot restore ./ready --exec 'cat /tmp/marker'
```

`save`, `restore` and `test` use the same VM image as `tinydock` itself, and
download it once if it is missing. A checkout uses its own `dist/` build first.
To select a specific image directory, pass `--dist DIR` or set `TINYDOCK_DIST`.

Each restore starts from the saved data. Use only trusted, disposable
guests. Snapshots contain secrets. Each restore reseeds the guest kernel's
random number generator from the host, so two VMs restored from one snapshot
get different values from `/dev/urandom`. Processes that were already running
at capture time, such as PostgreSQL or anything using OpenSSL, keep the random
state they had then. Restart them after restore if they generate keys or
tokens. See the [snapshot guide](../tools/snapshot-probe.md)
for PostgreSQL login, port mapping, tests and compatibility limits.

Use `tinydock snapshot copy --help` for storage commands. Native
snapshots can be inspected, verified and copied without booting the guest. The
[storage guide](oci-snapshots.md) covers local OCI layouts and digest-pinned transfers through OCI registries and
[S3-compatible storage](oci-snapshots.md#s3-compatible-storage).

For related local captures, [experimental snapshot packs](oci-snapshots.md#direct-restore-from-local-packs)
share unchanged data and restore directly into WASM memory. [Packed S3 transfers](oci-snapshots.md#packed-s3-transfers)
skip matching remote objects on push and can reuse a previous local download.
Shared packs can retain secrets from earlier guests.

Use `tinydock snapshot cache ls` to see cached revisions and disk usage.
The [cache guide](oci-snapshots.md#snapshot-cache) covers verification and removal.

There are also [encrypted backups and transfers](snapshot-encryption.md)
with a separate key file. Use `push-encrypted` and `pull-encrypted` for OCI
and S3. Normal saves and `push` still contain plaintext guest data.

## Snapshots from Node.js

Save a guest once and restore a fresh copy for each test.

```js
import { save, restore } from "tinydock";

const saved = await save("./fixture", { exec: "echo hello >/tmp/marker" });
const vm = await restore(saved.path);
try {
  console.log(await vm.exec("cat /tmp/marker"));
} finally {
  await vm.close();
}
```

For Docker data that does not fit in RAM, save
[a snapshot with a disk](node-api.md#snapshots-with-a-disk) (`--disk FILE`).

Use `--timings` with snapshot save, restore or test to see phase durations
on stderr. The [Node.js guide](node-api.md) covers
[progress markers and readiness checks](node-api.md#snapshot-timings-and-setup-progress),
Docker endpoints, cancellation
and [naming native, cached and packed snapshots](node-api.md#local-aliases)
so you can use `restore("@demo")` from any directory.

See the [roadmap](../ROADMAP.md) for what works and what comes next.
