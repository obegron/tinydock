# Experimental RAM-only VM snapshots

Save a running guest, exit Node, and restore the same guest in a fresh process.
Each restore starts from the saved state. Changes made after restore disappear
on exit. With an installed CLI, use `tinydock snapshot` in place of
`node tools/snapshot.mjs` below. Examples that read setup scripts and
the developer probes require a checkout.
New captures use format 3. See [storage and migration](../docs/oci-snapshots.md).

## Try it

Run from the repository root with dependencies installed and Node.js 22.15+
with Zstandard support. Snapshot commands look for a build in the package's
`dist/` directory, then the release image cached by a normal first launch
under `~/.cache/tinydock/dist/<version>`. They never download an image.
Use `--dist DIR` to override `TD_DIST` for one command. Launch tinydock once
to cache Bochs, or point `TINYDOCK_BOCHS_DIR` at a local build. Use
`TINYDOCK_EMULATOR=jslinux` for existing JSLinux snapshots.

```sh
node tools/snapshot.mjs save "$HOME/td-docker" --docker
node tools/snapshot.mjs restore "$HOME/td-docker"
```

The save directory must be new. Restore prints an `export DOCKER_HOST=...`
line with a fresh localhost port. Run that line in another terminal, then
try `docker ps`. Ctrl-C stops the restored guest. This uses a direct relay
to Docker with automatic port forwarding. Pulls after restore run in the guest.
At save time, `--pull IMAGE` uses tinydock's host-side fast pull for one
public image before running the setup script.

Use `--exec` for a setup script at capture or a one-off command at restore.
For example, try two independent restores of a small Alpine VM.

```sh
node tools/snapshot.mjs save "$HOME/td-alpine" --exec 'echo hello >/tmp/example'
node tools/snapshot.mjs restore "$HOME/td-alpine" --exec 'cat /tmp/example; rm /tmp/example'
node tools/snapshot.mjs restore "$HOME/td-alpine" --exec 'cat /tmp/example'
```

Commands run as root in the guest. The experiment allows 10 minutes per
agent command. Use only disposable, trusted workloads. Snapshots contain
guest memory, including secrets, and should be treated like executable code.
Keep them private and outside the repository. Checksums detect accidental
damage and cannot authenticate snapshots.

## PostgreSQL example

Install the host `psql` client. This example uses a free localhost port 5432.
Keep the same VM image and Node version for capture and restore.

```sh
node tools/snapshot.mjs save "$HOME/td-pg" --docker --pull postgres:17-alpine \
  --exec "$(cat tools/postgres-setup.sh)"
node tools/postgres-probe.mjs "$HOME/td-pg" 5432
```

Setup launches a container named `pg` with a disposable random password,
waits for the final PostgreSQL server, seeds one row and runs CHECKPOINT.
The probe restores twice. It commits an update and insert, checks both from
another host connection, then verifies that the second restore returns the
original data, server start time and database system identifier.

For interactive use, restore with port 5432 on the host.

```sh
node tools/snapshot.mjs restore "$HOME/td-pg" -p 5432:25432
```

In another terminal, run the printed `export DOCKER_HOST=...` command
and wait for the port forwarding message before connecting.

```sh
PGPASSWORD="$(docker exec pg printenv POSTGRES_PASSWORD)" \
  psql -X -h 127.0.0.1 -p 5432 -U postgres -c 'TABLE snapshot_probe'
```

For the original format 2 measurements on Linux with Node 26.15.0, PostgreSQL 17.12 and the v0.1.1 guest,
setup including capture took 298 s with cached image layers. The snapshot
was 511 MB and capture took 2.93 s. The first successful host SQL query
took 4.59 s and 4.56 s from launching each restore, including Docker
startup checks, forwarding, password lookup and connection. These runs
used memory-backed temporary storage. This is a test fixture, not a backup.

## Port remapping

Use `-p HOST:VM` or `--publish HOST:VM` during an interactive Docker restore.
The right side is the port Docker published **inside the VM**. For the
PostgreSQL example, the path is host 5432 → VM 25432 → container 5432.
Changing the host port leaves the saved snapshot and Docker metadata intact.
Docker inspection and `docker port` still show 25432. Use the chosen host
port in your client.

Omit `-p` to keep the original mapping. For another host port, try
`-p 5433:25432`. Repeat the option for distinct published ports, for example
`-p 5432:25432 -p 8080:28080` when both are published. Each mapping replaces
the default listener for that VM port and applies to its published TCP and
UDP bindings. Unspecified ports keep their original numbers. Mappings must
refer to running containers at restore time. The launcher checks for port
conflicts before forwarding, but another process can still race the bind.

## Reproduce the tests

```sh
node tools/snapshot-probe.mjs
node tools/snapshot-probe.mjs --docker
```

The probe runs separate save and restore processes. It compares the Linux
boot ID and a temporary file and resumes a stopped shell with SIGCONT.
The first restore deletes the marker. The second must recover it again.
Docker mode also builds a BusyBox image from guest files, starts a container,
and compares its running flag, PID and start time. A third restore serves
the Docker API to a separate client for container inspection.

On Linux with Node 26.15.0, the cached v0.1.1 guest, 1024 MiB RAM and a
memory-backed temporary directory, Docker was ready at cold boot in 26.18 s.
After container setup, capture took 1.27 s and wrote 287 MB. Restoring to a
successful host Docker API ping took 2.65 and 2.68 s including image checks
and relay startup. These are individual warm-cache measurements. Cold boot
ends at the guest agent announcement before container setup.

## How it works

Bochs captures between CPU slices once the agent poll is the only pending
request. The snapshot stores WASM memory in 4 MiB Zstandard blocks, along
with the stack pointer, clock, open file descriptors and poll continuation.
Restore skips boot, loads memory into a fresh instance, restores the open
files and reconnects the poll to the job queue. The optional JSLinux
adapter also saves its scheduled callbacks and JavaScript filesystem buffers.

The guest receives the clock sync command
through that poll. A new Node process resets performance.now(). The
worker offsets the emulator's monotonic clock to resume at capture time.
Without this correction the guest waited almost the entire previous process
uptime before responding. The launcher also refreshes guest wall time.
On the default network the guest agent checks the retained configuration
and sends an ARP request to the gateway so the fresh relay learns the
guest's MAC and IP. The agent waits up to one second for a matching reply
on eth0. The socket lives inside the guest and needs no host privileges.
If the probe fails or the snapshot lacks direct resume support, the launcher
runs the shell checks and BusyBox arping. If those fail, or the network
uses custom settings, the guest renews DHCP immediately. Otherwise the
DHCP client keeps its normal schedule.

## Limits

- The format depends on a specific emulator build and private Emscripten
  interfaces. The tool checks the emulator, kernel, configuration, root
  filesystem, Node version, platform and architecture. Keep the original
  distribution available. Legacy format 2 remains readable and can be migrated.
- No persistent disks, host shares, in-flight transfers or existing network
  connections are restored. Take snapshots only when applications are idle.
- Restores duplicate kernel identity, random generator state and application
  secrets. Avoid concurrent clones and sensitive or production workloads.
  Long suspensions and clock-sensitive services need further testing.
- Alpine mode uses 256 MiB with no relay. New Docker snapshots use 1536 MiB.
