# tinydock

Tinydock boots Alpine Linux x86_64 and Docker inside
[tinydock-bochs](https://github.com/obegron/tinydock-bochs), a WebAssembly
build of Bochs running in Node.js. Your Docker CLI or Testcontainers connects
through `DOCKER_HOST`.

Only Node.js (≥ 22.15) is needed to run it: no Docker, root, KVM or compiler.
The small C helper that runs inside the guest (`rootfs/tdio.c`) is compiled
when the image is built and ships in the prebuilt image.

```sh
git clone https://github.com/obegron/tinydock && cd tinydock && npm install
node bin/tinydock.mjs --disk ~/.tinydock/data.img      # boots to a shell
# in another terminal:
export DOCKER_HOST=tcp://127.0.0.1:2375
docker run -d -p 8080:80 nginx:alpine && curl 127.0.0.1:8080
```

On Windows, use `set DOCKER_HOST=tcp://127.0.0.1:2375` in `cmd.exe` or
`$env:DOCKER_HOST="tcp://127.0.0.1:2375"` in PowerShell.

On first run, tinydock downloads the prebuilt VM image for its version
(about 60 MB, from this repository's GitHub releases, verified by sha256) into
`~/.cache/tinydock/dist`. A local build in `dist/` or `--dist DIR` takes precedence
over the downloaded image. Tinydock separately verifies and caches the pinned
Bochs release in `~/.cache/tinydock/bochs/<version>`.

Behind an HTTP proxy, set `HTTPS_PROXY` (and `NO_PROXY` if needed) as usual.
The launcher sends its own downloads through it: the VM image, the emulator,
fast pull and snapshot registries. Connections to 127.0.0.1 always bypass the
proxy. With a proxy set, the launcher also trusts the operating system's CA
certificates, so a proxy that inspects TLS with a company certificate works
when the system trusts it. Otherwise, point `NODE_EXTRA_CA_CERTS` at the
certificate. `-v` shows the proxy, the bypass list and each download.
Network traffic from containers still connects directly, so a container that
needs the proxy must get it in its own environment. This needs a Node release
with `http.setGlobalProxyFromEnv` (Node 26 has it). Older releases print a
note and connect directly.

## How it works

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

## Usage

```
node bin/tinydock.mjs [options]

  --disk FILE           persistent data disk (images, containers, volumes); created sparse.
                        Without it, Docker data lives in RAM and is lost on exit.
  --disk-driver NAME    virtio (default) or nbd; both use the same disk image
  --disk-size SIZE      size for a new disk image (default 20G)
  --disk-readonly       never write to the --disk image: changes stay in RAM and are lost
                        at exit. Several VMs can use one image
  --share DIR           host directory, mounted read-write at /mnt/host in the guest
  --no-docker           plain Alpine machine: no dockerd, ready in about 3.5 s
  --mem MIB             guest RAM (default 1536, max 8192)
  --network LIST        what containers can reach: none, public, lan, ranges, names
  --jit                 faster long work, for more memory (experimental)
  --docker-port PORT    host port for the Docker API (default 2375)
  --docker-host ADDR    address for the API and forwarded ports (default 127.0.0.1)
  --port-range A-B      ports Docker picks for -P / random publishes (default 20000-29999)
  --no-fast-pull        pull inside the VM instead of on the host
  --no-autoforward      don't forward published ports to the host
  --app                 launch the console in its own window without a browser toolbar
  --web                 print a local browser URL for the VM shell and Docker dashboard
  --no-console          don't attach the VM console (logged to ~/.tinydock/console.log)
  --dns ADDR            IPv4 DNS server for the VM (default: the host's)
  --dns-search LIST     comma-separated search domains (default: the host's; "" for none)
  --resolv-conf FILE    take the DNS server and search domains from this file
  --relay-env K=V       extra rootlessRelay setting (repeatable)
  -v, --verbose         log API requests, pulls, forwards, proxy and DNS choices
```

The VM and its containers use the host's DNS server and search domains. The
guest can't reach a loopback resolver such as systemd-resolved's 127.0.0.53,
so then the launcher uses the upstream servers in
`/run/systemd/resolve/resolv.conf`. Without a usable IPv4 server it falls back
to 8.8.8.8 and says so. `--resolv-conf FILE` uses the first IPv4 nameserver
and the search line of another file; `--dns` and `--dns-search` still win.
On Windows, the search list comes only from
`--dns-search`. Snapshots follow the same rules: a restored VM takes the DNS
server and search list of the host that restores it, not of the one that saved it.

The console is the VM's shell. `exit` (or Ctrl-D, Ctrl-], SIGINT/SIGTERM) stops Docker, unmounts
the data disk cleanly, and exits.

### Browser console

For a VDI session or a basic Windows command prompt, run these commands from
the checkout to open a standalone window without an address bar or browser tabs.

```sh
npm install --include=optional
node bin/tinydock.mjs --app
```

On Windows, Tinydock looks for Microsoft Edge first and then Google Chrome.
On Linux and macOS it looks for installed Chromium-based browsers. Set
`TINYDOCK_BROWSER` to a browser executable path to choose one explicitly.
If app mode is unavailable, open the printed URL in a browser on the same
desktop. Use `--web` to print the link without launching a window.

**Terminal** connects to the Alpine shell. It supports ANSI 24-bit color,
Unicode emoji, window resizing, and Ctrl+Shift+C / Ctrl+Shift+V for copy
and paste. The page serves xterm.js and the terminal font, JetBrains Mono Nerd
Font, locally, so prompts with Powerline symbols and icons render without
installing anything. Emoji use the system's emoji font; without one they show
as boxes.
To try the colors, run this in the browser terminal.

```sh
printf '\033[38;2;255;99;71mHello 🐳\033[0m\n'
```

**Docker** refreshes every three seconds while visible. Guest CPU and RAM
cover the entire VM. Network totals and rates use the guest's eth0 interface.
Storage shows the persistent filesystem's usage and capacity with `--disk`,
or combined Docker and containerd RAM filesystem usage otherwise.

- Click a forwarded TCP port such as `8888 → 80/tcp` to open the service in
  a new browser tab. Links assume HTTP, or HTTPS for container ports 443
  and 8443. UDP and ports without active forwarding stay plain text.
- Click a container name or **Logs** for the last 500 lines of stdout and
  stderr. New output streams while the container runs. **Pause** holds the
  view while new lines are kept, and **Timestamps** adds Docker's receive
  time to each line.
- **Shell** opens an interactive `/bin/sh` inside a running container.
  The image must include that shell. Use `exit` to finish the session.
- **Stop** and **Restart** act on a running container. Docker waits up to
  10 s for it to exit before killing it. A stopped container offers
  **Start** and **Remove**. Remove asks for confirmation, keeps named
  volumes, and never forces a running container. The row shows Stopping…
  while Docker works. One container action and one image action can run at
  the same time, so a long pull doesn't block stopping a container. A red
  status dot marks a container that exited with a nonzero code.

Under **Docker → Images**, each row represents a local image tag or an
untagged image. Click the name for details: ID, digest, platform,
entrypoint and command, exposed ports, environment (values of names such as
`*PASSWORD*`, `*TOKEN*` or `*KEY*` are hidden), volumes, labels, layers with
sizes, and the containers that use it. **Pull image** accepts a repository
with an optional tag (default `latest`). **Update** pulls the selected tag
again. Pulls use the launcher's Docker proxy
and don't replace existing containers. The dashboard doesn't send registry
credentials. With fast pull, the page shows three steps: the download on the
host, the copy into the VM and the extraction there. Each has a bar in bytes
and an estimate of the time left. Open **Layers** to follow every layer.
`docker pull` in a terminal shows the same steps per layer. The page also
follows pulls made by other clients, such as `docker run` or Testcontainers.
Ctrl-C cancels a pull; an import that has begun in the VM still completes.

**Run** starts a new container in the background. For example, choose
`nginx:latest`, enter `8888:80` for published ports, and leave the command
blank for the image default. You can enter several mappings separated by
commas, such as `8888:80, 5353:53/udp`. The dialog suggests ports from the
image's exposed ports. Enter environment variables one `NAME=value` per line.
PostgreSQL, for example, needs `POSTGRES_PASSWORD` (or
`POSTGRES_HOST_AUTH_METHOD=trust` for a throwaway database). The optional
command accepts quoted arguments, such as `sh -c 'echo hello; sleep 60'`, but
expands no variables. **Privileged** gives the container full access to the
VM, including any `--share` folder. Db2 and Docker-in-Docker need it. To grant
less, add or drop single capabilities, such as `IPC_LOCK`, under **Advanced**.
If the container cannot start, the dialog stays open with the error and the
unused container is removed. On success the page switches
to **Containers** and highlights the new container. **Remove** asks for confirmation, then removes only the
selected tag or untagged image without forcing deletion.

**Duplicate** on a container opens the same form filled with its ports,
environment variables, command and capabilities, so you can change some and
start a new container. The original is not changed. Host ports that are in
use move to the next free port. Networks, restart policy, limits and
named volumes are copied too. Both containers then use the same named volumes,
so stop the original before starting a second database on its data. Files
written inside the original container are not copied. The form shows
environment values, including passwords, in plain text.

If a container exits right after starting, the page says so and offers its
logs. Press Ctrl+F6 to move the keyboard focus out of a terminal.

The Terminal tab keeps the VM shell separate. Switching to it or Docker
keeps the current container tab open. Click **×** on that tab to disconnect
without stopping the container. Opening another container or switching
between Logs and Shell replaces the current container session. If that
session is an open shell, the page asks first.
With `--no-docker`, the page shows only the Terminal tab: `--web
--no-docker` (or `--app --no-docker`) gives a browser shell on a plain Alpine
VM that boots in about 3.5 seconds, and `--share DIR` works there too.

Keep the URL private. It grants access to the guest root shell, including
any directory mounted with `--share`. The browser listener uses a random port
on 127.0.0.1 and a new token per launch. The Docker API still has its own
`--docker-host` and `--docker-port` settings.

One window or tab controls the console at a time. If another tab takes over,
the page offers **Use this tab**. After a lost connection it offers
**Reconnect**, which replays recent output. Closing the page leaves the VM
running. In the browser, `exit` starts a new shell and Ctrl+] is ordinary
input. Use the power button (it asks first) or Ctrl+C in the launcher to stop
the VM. Use `--disk` to persist Docker data.
The default CLI works with `npm install --omit=optional`. Both
`--app` and `--web` are incompatible with `--no-console`.

### Persistent storage

For a new disk, give `--disk` a path that doesn't exist. Tinydock creates a
sparse file and formats it on first boot. Reuse that path on later boots.
`--disk-size` only applies when creating a file.

Existing files must have an ext4 header with the extents feature enabled.
If the requested disk is unavailable, startup fails so you don't accidentally
run with temporary storage. If first boot was interrupted before formatting,
use a new path and keep the original file until you've checked its contents.

Tinydock locks the image while the VM runs. The lock uses the file's device
and inode, so a second local launcher also detects hard links. This is a
local safeguard. Keep images on one host and avoid opening the same image
from separate containers or network namespaces.

#### Sharing one disk between VMs

Pull large images once, then start any number of VMs from the same disk:

```bash
node bin/tinydock.mjs --disk images.img                  # pull images, then exit
node bin/tinydock.mjs --disk images.img --disk-readonly  # repeat as needed
```

With `--disk-readonly` the image is never written to. Each VM keeps its own
changes in the launcher's RAM and loses them at exit. Several of these VMs
can run at once. A VM that writes to the disk needs it alone.

#### Disk drivers

`--disk` attaches the data disk as a virtio-blk device. Linux sees
`/dev/vda`, and the emulator worker serves block requests directly from the
locked file descriptor. This needs no host mount, NBD module or elevated
privileges. Random 4 KiB I/O is about 10x faster than NBD (see
[Numbers](#numbers)).

`--disk-driver nbd` selects the older path: `tdio nbd` serves the disk to
the guest's NBD driver over the `.fscmd` channel. Both drivers use the same
ext4 image, so a disk can move between them. Shut down cleanly before
switching. `node tools/disk-switch.mjs` checks that images, containers and
volumes survive switching in both directions.

The launcher checks the emulator and the guest image before creating a
disk. An explicit `--disk-driver virtio` fails on builds without
virtio-blk (tinydock-bochs before v0.5.4, or an older guest image). Without
`--disk-driver`, those builds fall back to NBD with a note. Diskless guests
and snapshots don't attach a block device.

### Limit the network

Containers can reach everything that this computer can: the internet, and also your
local network. `--network` limits that:

```sh
tinydock --network none                                  # nothing
tinydock --network public                                # the internet, not the local network
tinydock --network 'public,192.168.1.20:5432'            # and one database
tinydock --network 'pypi.org:443,*.pythonhosted.org:443' # only these sites
```

- It works for `tinydock cluster` and for `tinydock snapshot save`, `restore` and `test`, too.
- The limits hold for the VM and all its containers, also those with `--privileged`.
  Published ports and traffic between containers work as before.
- `docker pull` still works, because tinydock pulls images on this computer. `RUN` in a
  Dockerfile runs in the VM, so it needs a rule.
- Names that are not allowed do not exist. An allowed name opens the addresses that DNS
  gives for it, so other sites at the same address, such as a shared CDN, are open as well.
- This computer itself (127.0.0.1) and cloud metadata (169.254.169.254) stay closed.
- In a cluster, containers can use the Docker API and have tinydock pull images. There the
  limits help against mistakes, not against a hostile program.

### Plain machine and host share

`tinydock --no-docker --share ~/stuff` boots Alpine x86_64 to a shell in about
3.5 seconds, with `~/stuff` mounted at `/mnt/host`. Add `--app` or `--web`
to get that shell in a browser window instead of the terminal. The mount is live and
read-write in both directions: no network, scp or netcat involved. In Docker
mode, containers can mount paths inside it as usual, such as
`docker run -v ~/stuff/data:/data …` or `./config` in a compose file.

The guest side is a FUSE filesystem (`tdio share`). Each file operation is one
request over the `.fscmd` channel, and the launcher performs it inside the share
directory; paths can't escape it. Files created from the guest belong to the
user running tinydock. Attribute caching is 1 second, so host-side changes show
up almost immediately. Large-file throughput is a few MB/s, limited by the guest CPU.

### Guest gzip and gunzip (experimental)

With guest image v0.3.2 or later, run `tdio gzip` and `tdio gunzip`
in the VM shell. They read stdin and write stdout. For example, with a
PostgreSQL container named `pg` and a host share mounted at `/mnt/host`:

```sh
set -eo pipefail
docker exec pg pg_dump -U test test | tdio gzip > /mnt/host/test.sql.gz.tmp
mv /mnt/host/test.sql.gz.tmp /mnt/host/test.sql.gz
```

To import into an existing empty database named `restored`:

```sh
set -eo pipefail
tdio gunzip < /mnt/host/test.sql.gz |
  docker exec -i pg psql -X -v ON_ERROR_STOP=1 -U test restored
```

The filter uses Node's native zlib over the existing 9p channel. It also
works without a host share. The launcher receives bytes only. No library
injection, guest kernel changes or elevated host privileges are required.
Programs inside containers keep their normal compression behavior.

Each VM supports eight concurrent filters. They send up to 512 KiB per
request, and send what they have after a 1 s pause in the input. A stream
expires after two minutes without a request. A filter waiting on a silent
producer sends an empty request every 30 s, so slow pipelines such as
`docker logs -f` keep working. Finish all streams
before saving a snapshot. A corrupt or incomplete stream can produce partial
output before the command fails, so check the pipeline status and use a
temporary file for backups.

### Compose and buildx

`docker compose` and `docker buildx` work with `DOCKER_HOST` pointing at
tinydock. Checked with Compose 5.8.1 and buildx 0.39.1:

- `docker compose up --build --wait` with a multi-stage build and build
  arguments, `apk add` during the build, a PostgreSQL healthcheck with
  `depends_on: condition: service_healthy`, inline `configs`, a named volume,
  service-name DNS and a published port. `exec`, `logs`, `restart`,
  `--scale`, `down` and `down -v` behave as usual, and named volumes keep
  their data across `down` and `up`.
- `docker build` and `docker buildx build --load` with the default `docker`
  driver, and with a `docker-container` builder created on a context that
  points at tinydock.

Some things differ from Docker on the host:

- **Bind mounts of host paths are empty.** `-v ./data:/data` or a Compose
  bind mount refers to a path inside the VM, so Docker creates an empty
  directory there. Start tinydock with `--share DIR` and mount paths inside
  `DIR`, or use named volumes.
- **Health checks get more time.** Failures in the first 5 minutes do not make
  a container unhealthy, or in 10 times its own start period if that is
  longer. Programs start slowly here. A check that succeeds counts at once.
- **Java servers start faster with one option.** For tests and development, give the
  container `JAVA_TOOL_OPTIONS=-XX:TieredStopAtLevel=1`, for example under `environment:`
  in Compose. It turns off Java's second compiler, which costs more than it gives during
  a start. With `--jit`, Kafka 3.9 started in 57 s instead of 92 s, and Keycloak 26 in
  about 9 minutes instead of 15. A server that runs for long under load is slower with it.
- **Python starts faster with compiled libraries.** The official `python` images leave
  Python's own library uncompiled, so each new container compiles what it imports. Add
  `RUN python -m compileall -q /usr/local/lib/python3.13` to your Dockerfile, after
  `pip install` and with your image's version. With `--jit`, importing 14 common modules
  in a new container took 2.3 s instead of 12.2 s. The build step took about a minute,
  and the image grew from 118 to 136 MB.
- **Only x86_64 images run.** `--platform linux/arm64` builds fail at the
  first `RUN` step with `exec format error`; the VM has no emulators for
  other architectures.

MySQL's image loads a table of all time zones at the first start, which alone
takes minutes here. If you do not use named time zones in SQL, set
`MYSQL_INITDB_SKIP_TZINFO=1`. Then the first start of `mysql:8.4` takes about
a minute with `--jit`, and several minutes on a busy computer. A [snapshot](#experimental-vm-snapshots) of the running
database avoids it.

`mariadb:11.4` makes a TLS key at its first start, although its entrypoint asks
for none. That takes a random time here, and the entrypoint gives up after about
30 seconds. This image leaves it out, and starts in 30 to 45 seconds. It also
turns TLS off in the database, so use it for tests only:

```dockerfile
FROM mariadb:11.4
RUN sed -i "s/ --ssl-cert='' --ssl-key='' --ssl-ca=''//" /usr/local/bin/docker-entrypoint.sh \
 && printf "[client]\nskip-ssl\n[mariadbd]\nskip-ssl\n" > /etc/mysql/conf.d/no-ssl.cnf
```

### Testcontainers

Set `DOCKER_HOST=tcp://127.0.0.1:2375`. Testcontainers for Java may also need
`TESTCONTAINERS_DOCKER_CLIENT_STRATEGY=org.testcontainers.dockerclient.EnvironmentAndSystemPropertyClientProviderStrategy`,
because it prefers a strategy saved in `~/.testcontainers.properties`. Published ports
(including Ryuk's) are forwarded on the same port number on 127.0.0.1 as soon as
a container starts, and removed when it stops. Tested with the Node
`testcontainers` package (Redis, `PING` → `PONG`).

A container does not start if one of its published ports is in use by another
program on this computer, or needs administrator rights (below 1024 on Linux).
The error names the port. `--no-autoforward` turns this check off along with
the forwarding.

On the development branch, you can run a test suite against a fresh copy
of a saved Docker guest. The command after `--` runs on the host. The VM
closes when the suite exits.

```sh
tinydock snapshot save ./docker-ready --docker
tinydock snapshot test ./docker-ready -- node --test
```

Servers that are slow to start can be
[saved while running](docs/node-api.md#start-with-the-containers-already-running)
and are then ready in about a second.
See [Testcontainers with snapshots](docs/node-api.md#testcontainers-with-snapshots)
for image preparation, aliases and the Node.js runner.

### Fast pull

The proxy answers `POST /images/create` itself:

1. It resolves the linux/amd64 manifest. It uses the client's `X-Registry-Auth` credentials or anonymous tokens.
2. It downloads layers in parallel and verifies their digests.
3. It decompresses gzip/zstd natively into `~/.cache/tinydock/layers` (keyed by diff ID).
4. It checks each layer again and makes the file list (tar-split) that Docker keeps for it. This work is much slower in the VM.
5. The guest runs `docker load` with a small archive that only names the layers. The VM's `dockerd` is built with `rootfs/dockerd.patch` and reads the layers straight from the host through pipes, without checking them again. Archives from elsewhere are still checked.

If the image is already in the VM, the pull just re-tags it. If anything fails,
the pull falls back to a normal pull inside the VM. Pulls by digest also use the
in-VM path, because `docker load` can't record repo digests.

After a pull, tinydock keeps the layers in `~/.cache/tinydock/layers` below 10 GB.
Those used longest ago go first, except any used within the last hour. Set
`TINYDOCK_LAYER_CACHE_GB` for another limit. You can also delete the folder.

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
`--jit`, the Nextcloud image (1.4 GB, 49,000 files and folders) is ready in the VM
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

## Several VMs as one Docker

A VM has one CPU core. `tinydock cluster` runs several VMs behind one Docker API,
which helps when several containers are busy at once. See the
[cluster guide](docs/cluster.md). With `--type k3s` it is a Kubernetes cluster for
`kubectl` and `helm` on your computer; see [Kubernetes](docs/kubernetes.md). Experimental.

## Experimental VM snapshots

Each snapshot needs the exact emulator, VM image and Node.js version it was
saved with. Many updates of tinydock keep the first two. The release notes say
when you have to save your snapshots again.

Use a new directory for each save. The following commands create a file inside the
guest and read it back twice. Each restore starts from the saved state.

```sh
tinydock snapshot save ./ready --exec 'echo hello >/tmp/marker'
tinydock snapshot verify ./ready
tinydock snapshot restore ./ready --exec 'cat /tmp/marker && rm /tmp/marker'
tinydock snapshot restore ./ready --exec 'cat /tmp/marker'
```

`save`, `restore` and `test` use the same VM image as `tinydock` itself, and
download it once if it is missing. A checkout uses its own `dist/` build first.
To select a specific image directory, pass `--dist DIR` or set `TD_DIST`.

From a checkout, save a running PostgreSQL container and restore it in a
fresh Node process.

```sh
node bin/tinydock.mjs snapshot save "$HOME/td-pg" --docker --pull postgres:17-alpine \
  --exec "$(cat tools/postgres-setup.sh)"
node bin/tinydock.mjs snapshot restore "$HOME/td-pg" -p 5432:25432
```

Here, host port 5432 connects to port 25432 published by Docker inside the VM.
Each restore starts from the saved data. Use only trusted, disposable
guests. Snapshots contain secrets. Each restore reseeds the guest kernel's
random number generator from the host, so two VMs restored from one snapshot
get different values from `/dev/urandom`. Processes that were already running
at capture time, such as PostgreSQL or anything using OpenSSL, keep the random
state they had then. Restart them after restore if they generate keys or
tokens. See the [snapshot guide](tools/snapshot-probe.md)
for PostgreSQL login, port mapping, tests and compatibility limits.

Use `tinydock snapshot --help` for storage commands. Native
snapshots can be inspected, verified and copied without booting the guest. The
[storage guide](docs/oci-snapshots.md) covers local OCI layouts and digest-pinned transfers through OCI registries and
[S3-compatible storage](docs/oci-snapshots.md#s3-compatible-storage).

For related local captures, [experimental snapshot packs](docs/oci-snapshots.md#direct-restore-from-local-packs)
share unchanged data and restore directly into WASM memory. [Packed S3 transfers](docs/oci-snapshots.md#packed-s3-transfers)
skip matching remote objects on push and can reuse a previous local download.
Shared packs can retain secrets from earlier guests.

Use `tinydock snapshot cache ls` to see cached revisions and disk usage.
The [cache guide](docs/oci-snapshots.md#snapshot-cache) covers verification and removal.

The development branch supports [encrypted backups and transfers](docs/snapshot-encryption.md)
with a separate key file. Use `push-encrypted` and `pull-encrypted` for OCI
and S3. Normal saves and `push` still contain plaintext guest data.

### Go back to a checkpoint

Remember a running VM as it is now, and go back to that whenever you like. For
example, fill a database once and reset it between tests:

```sh
tinydock                 # in one terminal
docker compose up -d     # in another one, and prepare your data
tinydock checkpoint
npm test
tinydock reset           # as after the checkpoint, in about 0.3 s
```

- Containers, their files, volumes, memory and running programs go back, also with
  `--disk`. New containers are gone, and removed ones are there again.
- `DOCKER_HOST` and the published ports stay the same. Open connections to the VM
  end at a checkpoint and at a reset, so clients have to connect again.
- There is one checkpoint at a time. It lasts until the next one, or until tinydock ends.
- It needs memory on your computer: 0.3 to 0.6 GB with a small PostgreSQL, and up to
  the VM's own memory after much work, because Linux keeps files that it has read. With `--disk`, the
  old content of blocks that change is kept in a file without a name beside the image.
- Files of a `--share` folder are on your computer and do not go back.
- It works for one VM with at most 3 GiB of memory, not for clusters.
- For VMs from snapshots there are [`vm.checkpoint()` and `vm.reset()`](docs/node-api.md) in Node.js.

### Keep a started Compose project

Large apps start slowly in a VM. Start them once, keep them in a snapshot, and
begin from there every time:

```sh
tinydock snapshot save ./my-app --jit --mem 3072 --docker --disk ./my-app.img -- \
  docker compose up -d --wait
tinydock snapshot restore ./my-app --jit
```

On a laptop with 8 cores, from the command to the first answer:

| | First start | From the snapshot |
|---|---|---|
| n8n with PostgreSQL and Redis | 15 min | 2.9 s |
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
- Ports are the same as in the Compose file. Change one with `-p HOST:VM`.
- Every restore begins from the saved state, and changes are gone after Ctrl-C.
  To keep data, use [`tinydock --disk`](#persistent-storage).
- Folders from this computer are not available in a snapshot. Use volumes, or
  copy the files into an image.
- For several VMs, [start copies of a cluster](docs/cluster.md#start-an-app-once-and-use-copies-of-it).
- To keep your changes too, use a [cluster with disks](docs/cluster.md#sleep). It
  goes on where you stopped it.

### Snapshots from Node.js

The development branch exposes an experimental ESM API. With the VM image
available locally, save a guest once and restore a fresh copy for each test.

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
[a snapshot with a disk](docs/node-api.md#snapshots-with-a-disk) (`--disk FILE`).

Use `--timings` with snapshot save, restore or test to see phase durations
on stderr. The [Node.js guide](docs/node-api.md) covers
[progress markers and readiness checks](docs/node-api.md#snapshot-timings-and-setup-progress),
Docker endpoints, cancellation
and [naming native, cached and packed snapshots](docs/node-api.md#local-aliases)
so you can use `restore("@demo")` from any directory.

See the [roadmap](ROADMAP.md) for what works and what comes next.

## Tests

Run `npm test` for the disk, worker and snapshot tests. After building the image,
run `npm run smoke` to boot Docker, check its API, reboot into Alpine, and
verify disk persistence and locking. To test a different image, use
`npm run smoke -- /path/to/dist`. The test uses a temporary disk.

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

- **Kernel**: Linux 6.18.71 with `kernel/9p-cache.patch`, built for the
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

### Emulator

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

### `--jit` (experimental)

Bochs interprets the guest's instructions. With `--jit`, or `TINYDOCK_JIT=1`,
tinydock also translates the guest code that runs most to WebAssembly, on a
second thread, while the guest runs. The option works for `tinydock`,
`tinydock cluster` and `tinydock snapshot save`, `restore` and `test`; the
Node API takes `jit: true`.

- Long work gains most. Code that runs only once stays as fast as without.
- Nothing new is translated while the computer has no core to spare, for
  instance when many VMs start at once. On a computer that other programs keep
  busy, short tests can still take a little longer (about 6% in one
  measurement with 5 of 8 cores in use).
- Each VM needs up to about 350 MiB more memory. At most 48 MiB of
  WebAssembly is kept per VM; what was not used for longest is freed.
- Snapshots hold no translated code. They can be saved and restored with and
  without `--jit`, and the guest speeds up again after a restore.
- With `snapshot test --each`, a VM uses what earlier ones translated. Eight
  database test files, one after another, take 33 s, and with four VMs at a
  time 12 s. Without sharing translated code and memory it was 42 s and 16 s,
  measured with v0.7.0.

On Linux with a Node.js that has `node:ffi`, such as 26.15, tinydock also asks for
2 MB memory pages for the VM. That makes work 2 to 7% faster, also without
`--jit`. `TINYDOCK_LARGE_PAGES=0` turns it off.

## License

The code in this repository uses the MIT license (see `LICENSE`). The
separately downloaded Bochs release includes its LGPL and TinyEMU MIT
notices.
The kernel and root filesystem contain GPL software (Linux, BusyBox, e2fsprogs) and Apache-2.0 software
(Docker, containerd, runc) under their own licenses. The browser console's
terminal font is JetBrains Mono Nerd Font under the SIL Open Font License 1.1
(`lib/web/fonts`).
