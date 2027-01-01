# Docker with tinydock

`tinydock` starts a VM with a real Docker Engine. Programs on your computer reach it at
`DOCKER_HOST=tcp://127.0.0.1:2375`, and published ports are open on your computer as usual.

- [Get the docker command](#get-the-docker-command)
- [Keep your data](#keep-your-data)
- [Folders of your computer](#folders-of-your-computer)
- [Compose, builds, and what differs](#compose-builds-and-what-differs)
- [Testcontainers](#testcontainers)
- [Limit the network](#limit-the-network)
- [Who can use the Docker API](#who-can-use-the-docker-api)
- [Company proxies](#company-proxies)
- [How pulls work](#how-pulls-work)

## Get the docker command

Testcontainers and other libraries need only `DOCKER_HOST`. For the `docker` command itself,
you do not need Docker Desktop or admin rights: it is one file.

Or use the one in the VM, with Compose: start `tinydock --share .`, and in the same folder
`tinydock exec "docker compose up -d"`. Builds and mounts such as `./config` work there too.

1. Get the newest archive for your system:
   [Windows](https://download.docker.com/win/static/stable/x86_64/),
   [Linux](https://download.docker.com/linux/static/stable/x86_64/),
   [macOS](https://download.docker.com/mac/static/stable/aarch64/).
2. Take only `docker` (`docker.exe`) out of it, and put it in a folder that is in your `PATH`.
3. For `docker compose`, get the file for your system from the
   [Compose releases](https://github.com/docker/compose/releases), and save it as
   `docker-compose` (`docker-compose.exe`) in `.docker/cli-plugins` in your home folder. On
   Linux and macOS, make it executable with `chmod +x`.

Then tell it where Docker is, in each terminal:

```sh
export DOCKER_HOST=tcp://127.0.0.1:2375           # Linux, macOS
set DOCKER_HOST=tcp://127.0.0.1:2375              # Windows, cmd.exe
$env:DOCKER_HOST="tcp://127.0.0.1:2375"           # Windows, PowerShell
```

Or once for all: `docker context create tinydock --docker host=tcp://127.0.0.1:2375`, and
`docker context use tinydock`.

## Keep your data

Without `--disk`, images, containers and volumes are in memory, and gone when tinydock stops.
That is right for tests. To keep them:

```sh
tinydock --disk ./docker.img
```

After the next start, containers with a restart policy run again. Start the others with
`docker start`.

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

### Several VMs with the same images

Pull large images once, then start any number of VMs from the same disk:

```bash
tinydock --disk images.img                  # pull images, then exit
tinydock --disk images.img --disk-readonly  # repeat as needed
```

With `--disk-readonly` the image is never written to. Each VM keeps its own
changes in the launcher's RAM and loses them at exit. Several of these VMs
can run at once. A VM that writes to the disk needs it alone.

## Folders of your computer

```sh
tinydock --share ~/projects
```

Containers can then mount every folder inside `~/projects` as usual, such as `./config` in a
Compose file. See [the share](linux-vm.md#share-a-folder) for how it works.

## Compose, builds, and what differs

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

- **Folders of your computer need `--share`.** For `-v ./data:/data` or a Compose bind
  mount, start tinydock with `--share DIR` and a folder that contains it. Without that,
  Docker refuses the container and says why. Named volumes always work.
- **Health checks get more time.** Failures in the first 5 minutes do not make
  a container unhealthy, or in 10 times its own start period if that is
  longer. Programs start slowly here. A check that succeeds counts at once.
- **Java servers start faster with one option.** For tests and development, give the
  container `JAVA_TOOL_OPTIONS=-XX:TieredStopAtLevel=1`, for example under `environment:`
  in Compose. It turns off Java's second compiler, which costs more than it gives during
  a start. Kafka 3.9 started in 57 s instead of 92 s, and Keycloak 26 in
  about 9 minutes instead of 15. A server that runs for long under load is slower with it.
- **Tests in Node.js are faster in one process.** The first request of each Node program, with `fetch` or `node:http`,
  takes 1.5 to 2 s, and the next ones 0.1 s or less. `node --test` starts a program for each file. With
  `--test-isolation=none`, five small files took 4 s instead of 13 to 17 s. The files then share their global
  state. In Node 22 the option is `--experimental-test-isolation=none`.
- **Python starts faster with compiled libraries.** The official `python` images leave
  Python's own library uncompiled, so each new container compiles what it imports. Add
  `RUN python -m compileall -q /usr/local/lib/python3.13` to your Dockerfile, after
  `pip install` and with your image's version. Importing 14 common modules
  in a new container took 2.3 s instead of 12.2 s. The build step took about a minute,
  and the image grew from 118 to 136 MB.
- **Node.js programs can keep compiled code.** Set `NODE_COMPILE_CACHE` to a folder in a volume,
  so that it survives the container. It needs Node.js 22.1 or newer in the image. With Ghost,
  `NODE_COMPILE_CACHE=/var/lib/ghost/content/.node-cache` made later starts 12 to 16% shorter. The first
  start, which fills the folder, took as long as before. We measured only Ghost.
- **Only x86_64 images run.** `--platform linux/arm64` builds fail at the
  first `RUN` step with `exec format error`; the VM has no emulators for
  other architectures.

MySQL's image loads a table of all time zones at the first start, which alone
takes minutes here. If you do not use named time zones in SQL, set
`MYSQL_INITDB_SKIP_TZINFO=1`. Then the first start of `mysql:8.4` takes about
a minute, and several minutes on a busy computer. A [snapshot](snapshots.md) of the running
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

To start a large project once and begin from there every time, see
[Keep a started Compose project](snapshots.md#keep-a-started-compose-project).

## Testcontainers

The simplest way sets everything by itself, and stops the VM at the end:

```sh
tinydock -- npm test        # or mvn verify, pytest, go test ./...
```

With a tinydock in another terminal, set `DOCKER_HOST=tcp://127.0.0.1:2375`. Testcontainers for Java may also need
`TESTCONTAINERS_DOCKER_CLIENT_STRATEGY=org.testcontainers.dockerclient.EnvironmentAndSystemPropertyClientProviderStrategy`,
because it prefers a strategy saved in `~/.testcontainers.properties`. Published ports
(including Ryuk's) are forwarded on the same port number on 127.0.0.1 as soon as
a container starts, and removed when it stops. Tested with the Node
`testcontainers` package (Redis, `PING` → `PONG`).

A container does not start if one of its published ports is in use by another
program on this computer, or needs administrator rights (below 1024 on Linux).
The error names the port. `--no-autoforward` turns this check off along with
the forwarding.

You can run a test suite against a fresh copy
of a saved Docker guest. The command after `--` runs on the host. The VM
closes when the suite exits.

```sh
tinydock snapshot save ./docker-ready
tinydock snapshot test ./docker-ready -- node --test
```

Servers that are slow to start can be
[saved while running](node-api.md#start-with-the-containers-already-running)
and are then ready in about a second.
See [Testcontainers with snapshots](node-api.md#testcontainers-with-snapshots)
for image preparation, aliases and the Node.js runner.

## Limit the network

Containers can reach everything that this computer can: the internet, and also your
local network. `--network` limits that:

```sh
tinydock --network none                                  # nothing
tinydock --network sink                                  # nothing, but every connection is answered and recorded
tinydock --network public                                # the internet, not the local network
tinydock --network 'public,192.168.1.20:5432'            # and one computer there
tinydock --network 'pypi.org:443,*.pythonhosted.org:443' # only these sites
tinydock --network public,silent                         # as public, but others never answer
```

- `tinydock network LIST` changes the limits while the VM runs, and cuts open connections that they do not
  allow. `tinydock network` shows them.
- `sink` is a [fake internet](agents.md#a-fake-internet). With `--mock FILE`
  [you decide how it answers](agents.md#decide-how-it-answers), alone or beside the real internet.
- The others work for `tinydock cluster` and for `tinydock snapshot save`, `restore` and `test`, too.
- The limits hold for the VM and all its containers, also those with `--privileged`.
  Published ports and traffic between containers work as before.
- `docker pull` on this computer still works, because tinydock pulls images there, but not through
  `tinydock exec`, which runs it in the VM. `RUN` in a
  Dockerfile runs in the VM, so it needs a rule.
- What is not allowed is refused at once, so programs fail quickly. With `silent` in the list, it never answers,
  as behind many firewalls, and names that are not allowed get an address where nobody answers.
- Names that are not allowed do not exist, unless the list has `silent`. An allowed name opens the addresses that DNS
  gives for it, so other sites at the same address, such as a shared CDN, are open as well.
- Allowed names are looked up by the DNS server of this computer, which can be one in your local
  network. Another one: `--dns 1.1.1.1`.
- This computer itself (127.0.0.1) and cloud metadata (169.254.169.254) stay closed.
- In a cluster, containers can use the Docker API and have tinydock pull images. There the
  limits help against mistakes, not against a hostile program.
- `tinydock net` shows what containers contact, and what was refused. See
  [Look inside](agents.md#look-inside).

## Who can use the Docker API

Only programs and users on this computer, as the API listens on 127.0.0.1. They need no password. They
control the VM, and can read and change the `--share` folder. Your other files are out of reach.
On a computer that you share with others, keep that in mind.

- Web pages cannot use the API: tinydock refuses requests that come from a page or use
  another name than `localhost` or an address. With `--bind`, other programs can use any name. This also holds for VMs that a program restores
  with `restore()` in Node.js.
- `--bind ADDR` opens the API and the published ports on another address, for example for
  other computers. Then everybody who can reach that address controls the VM.
- Containers can reach your local network unless you use `--network`.

## Company proxies

Set `HTTPS_PROXY`, and `NO_PROXY` if needed. tinydock uses them for its own downloads: the VM
image, the emulator, images of `docker pull` and snapshot registries. It then also trusts the
certificates of your system, for a proxy that opens TLS connections with a company certificate.
Otherwise, set `NODE_EXTRA_CA_CERTS` to the certificate's file. `-v` shows what it uses. It
needs Node.js 22.21, 24.5 or newer.

Containers connect directly. One that needs the proxy must get it in its own environment.

## How pulls work

The proxy answers `POST /images/create` itself:

1. It resolves the linux/amd64 manifest. It uses the client's `X-Registry-Auth` credentials or anonymous tokens.
2. It downloads layers in parallel and verifies their digests.
3. It decompresses gzip/zstd natively into `~/.cache/tinydock/layers` (keyed by diff ID).
4. It checks each layer again and makes the file list (tar-split) that Docker keeps for it. This work is much slower in the VM.
5. The guest runs `docker load` with a small archive that only names the layers. The VM's `dockerd` is built with `rootfs/dockerd.patch` and reads the layers straight from the host through pipes, without checking them again. Archives from elsewhere are still checked.

If the image is already in the VM, the pull just re-tags it. If anything fails,
the pull falls back to a normal pull inside the VM. Pulls by digest also use the
in-VM path, because `docker load` can't record repo digests.

tinydock also keeps what each image consists of. For an image that it has, it only asks the registry whether the
tag has changed, which Docker Hub does not count as a download. If the registry refuses, because you have reached
its limit, or cannot be reached, you get the image as you last had it, and the pull says so. Use an account
(`docker login`) for more downloads.

At Docker Hub's limit, or when it is down, official images such as `nginx` or `postgres` that you do not have yet come from
`public.ecr.aws` or `mirror.gcr.io`, which have the same ones. The pull says so, and whether Docker Hub confirmed that
it is the same image. Your account's password is never sent there. `TINYDOCK_MIRRORS` sets other places, such as
`registry.example.com/library`, separated by commas, and an empty one turns this off.

All of this is for `linux/amd64` images that you pull by tag from outside of the VM, not for `docker build` or a `docker` command inside it.

After a pull, tinydock keeps the layers in `~/.cache/tinydock/layers` below 10 GB.
Those used longest ago go first, except any used within the last hour. Set
`TINYDOCK_LAYER_CACHE_GB` for another limit. You can also delete the folder.
