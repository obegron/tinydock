# How tinydock works

```
docker CLI / Testcontainers
   │ tcp 127.0.0.1:2375
   ▼
launcher (Node)
 ├─ Docker API proxy ── POST /images/create → fast pull on the host
 ├─ auto-forward ────── container start/die events → relay port rules
 ├─ rootlessRelay child (npm dependency, unmodified): DHCP, NAT, TCP, port forwards
 └─ emulator worker thread (Bochs WASM)
      ├─ virtio-blk ⇄ Node file descriptor (--disk, the default driver)
      ├─ virtio-net ⇄ relay WebSocket (Docker API, container networking)
      └─ 9p ".fscmd" xhr channel ⇄ launcher (in-process, no network):
           /dist/…   root filesystem and kernel
           /disk     data disk with --disk-driver nbd, as /dev/nbd0 via `tdio nbd`
           /file/…   image archives for `docker load`
           /agent/…  guest job queue (fast pull, shutdown)
           /share    --share directory, FUSE-mounted at /mnt/host by `tdio share`
```

The emulated network is CPU-bound (about 2.6 MiB/s down when measured), so bulk data goes another way. The emulator's 9p
server has a command file (`/.fscmd`) that makes the emulator itself issue an
HTTP request and store the reply in a guest file. In Node, the launcher answers
those requests in-process, which gives a host↔guest pipe of about 30 MB/s.
`rootfs/tdio.c` uses it for streaming pulled images in, for the agent's job
queue, for the host share and for the NBD data disk (`--disk-driver nbd`, a
kernel NBD device with no network involved).

## Disk drivers

`--disk` attaches the data disk as a virtio-blk device. Linux sees
`/dev/vda`, and the emulator worker serves block requests directly from the
locked file descriptor. This needs no host mount, NBD module or elevated
privileges. Random 4 KiB I/O is about 10x faster than NBD (see
[Numbers](#numbers)).

`--disk-driver nbd` selects the older path: `tdio nbd` serves the disk to
the guest's NBD driver over the `.fscmd` channel. Both drivers use the same
ext4 image, so a disk can move between them. Shut down cleanly before
switching. `node tools/disk-switch.mjs` checks that images, containers and
volumes survive switching in both directions. Disks below 512 MiB are an
exception: `mkfs` gives them blocks of 1 KiB, which NBD cannot read here. They
work with virtio only, and a start with `--disk-driver nbd` says so.

A disk belongs to one process, from `openDisk()` to `close()` (`lib/disk.mjs`).
A new one is made as `FILE.tinydock-new`, and gets its name when it has its
whole size and is locked. Whoever waited for a lock looks again whether the
path still leads to that file, and what is in it. A new disk that no VM has
formatted is removed while it is still locked.

A reset of a VM with a disk first writes the old blocks to
`FILE.tinydock-reset-ID`, and then to the disk (`lib/disk-reset.mjs`). So it needs
as much free room as has changed since the checkpoint. Without that room it does
not begin, and the VM runs on. Meanwhile the first 512 bytes of the disk, which
ext4 does not use, name that file. If the reset ends halfway, the next start finds
this mark and finishes it, also through a hard link. A backup from before has no
mark, so the file never changes it. Keep the file with a disk that you move in
this state: without it, the disk is refused.

The disks of a cluster go back together. Each gets its file and its mark first.
Then one small file, `.tinydock-reset-ID` in the folder of the disks, decides for
all of them. A start after a crash finishes the reset of every disk if it is there,
and else leaves every disk as it was.

The launcher checks the emulator and the guest image before creating a
disk. An explicit `--disk-driver virtio` fails on builds without
virtio-blk (tinydock-bochs before v0.5.4, or an older guest image). Without
`--disk-driver`, those builds fall back to NBD with a note. Diskless guests
and snapshots don't attach a block device.

## Numbers

Measured on 2026-12-23 with `node tools/readme-numbers.mjs` on tinydock-bochs
v0.7.1, Node 26.15.1 and an AMD Ryzen 7 5800H running Linux. Boot times are
medians of three launches, from starting the launcher to its ready line. Each
disk pair formats a fresh disk and then reopens it. The other rows are single
runs. Pulls use Docker Hub, so they depend on the network. Each run starts
with an empty host layer cache. The columns use `--disk-driver=nbd` and
`--disk-driver=virtio` (`--disk-only` for the second run).

The agent waits for the Docker socket and probes `/_ping` on the guest API.
This avoids starting the Docker CLI repeatedly during boot. The first
guest-side `docker version` command then takes about 1.7 s in a RAM guest.

| | NBD disk | virtio-blk disk (default) |
|---|---|---|
| boot to Docker API ready, Docker data in RAM | 13.9 s | |
| boot to Docker API ready, new `--disk` (formatted) | 16.0 s | 15.2 s |
| boot to Docker API ready, existing `--disk` (checked) | 17.0 s | 15.3 s |
| boot to a shell, `--no-docker` | 2.2 s | |
| `docker pull alpine:3.23` | 5.4 s | 4.3 s |
| `docker pull nginx:alpine`, empty host cache | 11.1 s | 9.6 s |
| `docker pull nginx:alpine`, warm host cache | 9.9 s | 8.4 s |
| `docker pull nginx:alpine`, in-VM (`--no-fast-pull`, Docker data in RAM) | 31 s | |
| re-pull of a present image | 1.1 s | 1.0 s |
| `docker run -d -p` nginx, to the command returning / first HTTP response | 6.8 s / 7.7 s | 3.3 s / 4.0 s |
| data disk (ext4) write / read | 20 MB/s / 37 MB/s | 59 MB/s / 116 MB/s |
| host share (`/mnt/host`) write / read | 26 MB/s / 17 MB/s | 27 MB/s / 19 MB/s |
| guest network through the relay | 4.0 MiB/s down, 10.1 MiB/s up | 4.0 MiB/s down, 10.5 MiB/s up |
| guest CPU: BusyBox sha256sum / gzip | 2.8 MB/s / 0.7 MB/s | 3.0 MB/s / 0.9 MB/s |

Docker in the guest now uses crun instead of runc. Through the host
Docker API, `docker exec` into a running container takes 0.39 s instead of
1.13 s, and `docker run --rm alpine true` 2.1 s instead of 3.3 s, with the
default seccomp profile (`node tools/exec-bench.mjs`).

Before v0.4.0, `dockerd` checked every layer in the VM. Now the host does that,
and `dockerd` reads the layers straight from it. Unpacking takes 1.8 to 3.2
times less time, and the Db2 image (3.2 GB) under 4 minutes instead of 10 to 11.

Now the host also turns each layer into an EROFS image, a read-only file system
(`lib/erofs.mjs`), and the VM mounts that instead of creating every file. This
happens for pulls through the launcher, on a disk and in RAM. Docker still unpacks
layers from `docker load`, and the few that an image cannot hold. On a disk, with
translated code, the Nextcloud image (1.4 GB, 49,000 files and folders) is ready in the VM
in 48 s instead of 174 s, and removed in 5 s instead of 22 s.

On the PostgreSQL fixture tools with a virtio-blk disk, random 4 KiB writes
with `fdatasync` reach about 2,300-2,900 per second, against 250-280 on NBD.
Random 4 KiB reads reach about 4,800-5,400 per second, against 370-400.
PostgreSQL commits take about 3 ms each, against 6.4-7.0 ms
(`tools/disk-profile.mjs --random`, `tools/disk-postgres.mjs`).

Relay tuning (see `lib/relay.mjs`). The rate cap is lifted, the window is 65535,
and pacing is fixed at 32 segments every 5 ms. Jumbo frames stall the emulated
NIC, so MTU stays 1500. `node tools/api-throughput.mjs` measures each layer
between the host and a container, in both directions:

| 32 MiB of random data | Guest to host | Host to guest |
|---|---|---|
| `docker exec` inside the guest, no network | 15.0 MiB/s | 14.4 MiB/s |
| plain TCP over a relay port forward | 9.8 MiB/s | 6.4 MiB/s |
| Docker API from the host (`exec` / `exec -i`) | 6.9 MiB/s | 3.2 MiB/s |

The launcher's Docker proxy adds no measurable cost. Traffic out of the
guest is limited by the guest CPU. With the earlier 16-segment pacing,
traffic into the guest reached 4.0 MiB/s over TCP and 2.3 MiB/s through
the Docker API. Larger bursts or no pacing slowed traffic out of the guest.

## Limits

- The emulated CPU is a Haswell Core i7-4770 that also reports the SHA
  extensions. It covers x86-64-v3 (SSE4.2, CMPXCHG16B, AVX2, BMI2, FMA, MOVBE)
  but has no AVX-512, so programs built for x86-64-v4 fail; glibc reports "CPU
  ISA level is lower than required". Software that uses the SHA instructions
  (Go, OpenSSL) hashes about 6x faster than with AVX2, which speeds up Docker
  image imports. BusyBox `sha256sum` does not use them.
- Guest RAM is at most 8 GiB, and 3 GiB for snapshots. The emulator's wasm32
  heap holds 4 GiB, so a larger guest keeps 3 GiB there and RAM not in use
  moves to Node.js memory outside it. Using more than 3 GiB at once is slower.
  Host memory use grows with what the guest touches: about 600 MiB idle,
  and close to the full size when the guest RAM is in use.
- It's an emulator: CPU-heavy work runs hundreds of times slower than native
  (sha256 at about 2.6 MB/s, gzip at about 0.8 MB/s).

## Translated code (`--no-jit`)

Bochs interprets the guest's instructions. Unless `--no-jit` or `TINYDOCK_JIT=0` is set,
tinydock also translates the guest code that runs most to WebAssembly, on a
second thread, while the guest runs. The option works for `tinydock`,
`tinydock cluster` and `tinydock snapshot save`, `restore` and `test`; the
Node API takes `jit: false`. It was off by default up to v0.29.0 (`--jit`).

- Long work gains most. Code that runs only once stays as fast as without.
- Nothing new is translated while the computer has no core to spare, for
  instance when many VMs start at once. On a computer that other programs keep
  busy, short tests can still take a little longer (about 6% in one
  measurement with 5 of 8 cores in use).
- Each VM needs up to about 350 MiB more memory. At most 48 MiB of
  WebAssembly is kept per VM; what was not used for longest is freed.
- Snapshots hold no translated code. They can be saved and restored with and
  without `--no-jit`, and the guest speeds up again after a restore.
- With `snapshot test --each`, a VM uses what earlier ones translated. Eight
  database test files, one after another, take 33 s, and with four VMs at a
  time 12 s. Without sharing translated code and memory it was 42 s and 16 s,
  measured with v0.7.0.

On Linux with a Node.js that has `node:ffi`, such as 26.15, tinydock also asks for
2 MB memory pages for the VM. That makes work 2 to 7% faster, also without
`--no-jit`. `TINYDOCK_LARGE_PAGES=0` turns it off.

## Build

You only need this to change the image. Building needs Docker (for the
rootfs), a kernel toolchain (gcc, make, flex, bison, bc, libelf, lz4),
Python 3, zstd and Node ≥ 22.15.

```sh
./build.sh          # kernel and rootfs in ./dist, emulator in the cache
./build.sh rootfs   # root filesystem only
./build.sh kernel   # kernel only
./build.sh bundle   # pack ./dist into out/tinydock-dist-<version>.tar.zst
```

When you push a `v<version>` tag matching `package.json`, the release
workflow builds the kernel and rootfs, tests the bundle with the packaged
CLI, then attaches the bundle to the GitHub release. The bundle's `NOTICE` lists the
third-party sources (Linux, Alpine package versions in `packages.txt`).

- `kernel/tinydock.config`: config fragment on top of `allnoconfig`.
  `kernel/config-6.18.71-tinydock` is the resolved config.
- `rootfs/`: Dockerfile, `init` (PID 1), `tdio.c`, `td-agent`,
  `td-shutdown`, and the dockerd/containerd configs.
- `tools/tar2vfsync.py`: converts `docker export` output to TinyEMU's 9p file layout.
- `TINYDOCK_BOCHS_DIR=DIR` selects a local Bochs build such as
  `tinydock/out` in the tinydock-bochs checkout.

## Tests

`npm run check` runs everything that needs nothing but this computer: the unit
tests, the fuzzer, and the checks with real VMs, snapshots, Testcontainers, a
cluster and Kubernetes, several at a time. Run it before a release. It takes 3
to 5 minutes, and the first time 3 to 10 more, for a Kubernetes cluster that it
keeps in `~/.cache/tinydock/check`. With `-- --host-docker`, it also starts a
registry and S3 servers in this computer's own Docker. `npm run check -- smoke`
runs only one.

Run `npm test` for the disk, worker and snapshot tests. After building the image,
run `npm run smoke` to boot Docker, check its API, reboot into Alpine, and
verify disk persistence and locking. To test a different image, use
`npm run smoke -- /path/to/dist`. The test uses a temporary disk.

`node tools/fuzz.mjs` feeds random and broken input to what reads from a VM, a
registry or a web page, for 50 seconds. It prints the seed of a failure, which
repeats it. With `bwrap` on Linux it cannot change files or reach the internet;
without it, the shared folder is left out.

After `./build.sh` and `./build.sh bundle`, run `npm run smoke:release`
to check the release locally. It unpacks the npm tarball outside the
checkout, reuses installed dependencies, copies the installed Bochs build
into an isolated cache and checks the local bundle and checksum. It then
saves an Alpine guest and verifies and restores both native and packed
snapshots. The test uses a temporary home directory and works offline.

GitHub Actions runs the unit tests on pushes to main and pull requests.
Starting the **test** workflow manually also builds the VM, restores Alpine
and Docker snapshots and checks transfers through disposable OCI and S3 servers.

## Emulator notes

- **Kernel**: Linux 6.18.71 with the patches in `kernel/`, built for the
  emulator (virtio-pci, 9p root, hvc console, no ACPI/SMP/modules). It adds the
  BPF syscall, seccomp, veth, bridge, netfilter and NBD.
- **No 9p ACLs**: the emulator's 9p server has no xattrs. With
  `CONFIG_9P_FS_POSIX_ACL`, every exec fails with `-ENOTSUPP` (-524).
- The emulated TSC follows the host's clock at 1 GHz (since tinydock-bochs
  0.13), so the guest boots with `tsc=reliable tsc_early_khz=1000000`. Its clock
  is exact, but sleeps still end at the next 10 ms tick: `highres=off nohz=off`,
  because finer timers made Docker commands about 10% slower and MySQL's first
  start about 20%. `noapictimer` selects the PIT for timers. Every two minutes,
  init checks the time of day with `tdio clock`, or the RTC if that fails.
- **NBD** (`--disk-driver nbd`): `tdio` sets up `/dev/nbd0` with ioctls over a socketpair and holds
  it read-only. A read-write holder blocks mounting, because `BLK_DEV_WRITE_MOUNTED` is off.
- **`.fscmd`**: the 9p server holds a read of `/.fscmd` until the request
  completes, so `tdio` sleeps in the kernel instead of polling. It falls back
  to polling only when all 16 hold slots are busy.
- **Idle**: on Bochs, a halted guest returns to the host until its next
  PIT or RTC timer is due, and the worker sleeps that long. Console input,
  packets, fetch completions and agent jobs wake it early. An idle restored
  guest uses about 6–9% of a host core, mostly for the guest's 100 Hz tick.
- **API proxy**: `docker run` waits for the headers of its `/wait` call before
  starting the container, so the proxy flushes response headers immediately. It
  also forwards the body of hijacked requests (`exec start`), which Node parses
  separately from the upgraded socket.

## Emulator

Tinydock runs on [tinydock-bochs](https://github.com/obegron/tinydock-bochs),
an open Bochs x86_64 build for WebAssembly that uses TinyEMU's VirtIO and 9p
code. Snapshots require the exact build used at capture.

The earlier JSLinux engine was retired on 2026-12-20, along with format 2
snapshots and `snapshot migrate`. Recreate snapshots from that engine on Bochs.

See [Numbers](#numbers) for current timings. Restoring a Docker snapshot
reaches Docker API readiness in about 0.5 s.

Before retiring JSLinux, both engines ran the same Docker setup on
2026-12-20, from a fresh boot to postgres:14-alpine running (Node 26.15.1,
tinydock-bochs 0.5.0). Write times are 4,000 rows in 200-row INSERTs and
include about 3.1 s of `docker exec` overhead.

| Measurement | Bochs | JSLinux |
| --- | ---: | ---: |
| Boot to guest ready | 26 s | 26 s |
| Setup with two PostgreSQL servers and a jemalloc build | 5.6 min | did not finish in 30 min |
| One PostgreSQL server, no jemalloc | — | not ready 20 min after the image import |
| 4,000-row write, musl | 4.4–4.6 s | — |
| 4,000-row write, jemalloc | 4.5–5.3 s | — |
| Restore | 0.81 s | — |
| Idle agent CPU in the guest | 0% (held 9p read) | 17–43% (polling) |
