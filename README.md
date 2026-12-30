# tinydock

A whole Linux computer with Docker, in a Node.js process. No admin rights, no virtualization,
nothing to install.

```sh
npx tinydock
```

The first start downloads 62 MB once, from the releases of this project, and checks them with SHA-256. After about 15 seconds you have a real Docker Engine on
your computer:

```sh
export DOCKER_HOST=tcp://127.0.0.1:2375     # in another terminal
docker run -d -p 8080:80 nginx:alpine
curl --retry 5 --retry-connrefused http://127.0.0.1:8080
```

It needs Node.js 22.15 or newer, on an ordinary user account. Inside is a PC in software: the
Bochs emulator as WebAssembly, with Alpine Linux and Docker.

For the commands below, install it: `npm install --global tinydock`. For the tests of a Node.js project, use
`npm install --save-dev tinydock`, and write `npx` before them.

**What to expect.** Emulation costs speed. A shell, a web server or a database for tests works
well. Work that computes a lot is many times slower than normal, and the first start of a large
Java app takes minutes. You can [save it running](#start-slow-things-once), and it starts in
seconds from then on.

New to this? `npx tinydock learn` has five short lessons on real machines. Each step shows a command, and Enter runs it.

**On an Android phone,** it works in [Termux](https://termux.dev), without root: `pkg install nodejs`, then `npx tinydock`. On a
Samsung Galaxy A52s from 2021, plain Linux was ready in 6.6 seconds, and the phone's browser showed a website from a container.
Android can end Termux in the background. *Acquire wakelock* in its notification helps against that.
`--disk` keeps your files for the next time. On an SD card, add `--disk-size 4G`: most cards cannot leave empty space out, so
the whole disk is written at the start.

![btop in tinydock on the phone: Linux with 1.46 GiB of memory, on what it takes for an Intel i7-4770](https://raw.githubusercontent.com/obegron/tinydock/main/docs/android.jpg)

## What people use it for

- [Docker and Testcontainers](#docker-and-testcontainers) where Docker cannot be installed
- [A database that goes back to a known state in 0.2 seconds](#reset-a-database-in-02-seconds)
- [A Linux machine](#a-linux-machine) on a locked-down PC, much like WSL
- [A sandbox that an agent can use](#a-sandbox-that-an-agent-can-use), and look into
- [Finding out why something hangs](#find-out-why-something-hangs), also across several machines
- A place to practise: break a disk, a firewall, a swarm or a release, repair it, and go back
- [Kubernetes, or several machines as one Docker](#kubernetes-and-clusters)

## Docker and Testcontainers

Run your tests with a Docker of their own. tinydock starts it, sets `DOCKER_HOST`, and stops it
at the end:

```sh
npx tinydock -- npm test
```

A container that runs is often not ready yet. `tinydock wait` waits until its servers really answer:

```sh
docker compose up -d && tinydock wait -- npm test
```

Testcontainers needs nothing else, in any language. Saved with the database running, the same tests
take seconds: [a complete example for Node.js](docs/testcontainers.md). For the `docker` command, you need
[one file, without an installer](docs/docker.md#get-the-docker-command).

```sh
tinydock --disk ./docker.img     # keep images, containers and volumes
tinydock --share .               # for Compose files that mount ./config
tinydock ui                      # a page to start, open and stop all your machines
tinydock --web                   # a dashboard of this one in the browser
tinydock --detach                # in the background, until tinydock stop
```

Without `--disk`, everything is gone when tinydock stops. `docker compose`, `docker build` and
buildx work. Images must be for x86-64. More in the [Docker guide](docs/docker.md)
and about [the page for all machines](docs/ui.md).

## Reset a database in 0.2 seconds

Fill a database once. Then go back to exactly that after every test:

```sh
tinydock checkpoint
npm test                # delete, migrate, break it
tinydock reset          # [tinydock] tinydock is back at the checkpoint after 0.2 s
```

It is not a rollback or a restart. The whole machine goes back, with its memory: containers,
volumes and running programs, whatever database you use. In our test, a PostgreSQL with 100,000
rows was back in 0.2 s after half of them were deleted, every time.
[More about checkpoints](docs/snapshots.md#go-back-to-a-checkpoint)

## Start slow things once

A snapshot is a machine saved in files, with everything running. Start as many copies as you
like, each in about a second and each with its own data:

```sh
tinydock snapshot save ./my-app --disk ./my-app.img -- docker compose up -d --wait
tinydock snapshot restore ./my-app
```

| On a laptop | First start | From the snapshot |
|---|---|---|
| n8n with PostgreSQL and Redis | 10 min | 2.9 s |
| Elasticsearch 9.2 | 14 min | 2.7 s |
| WordPress with MySQL 8.4 | 3 min | 6.1 s |

In Node.js tests, `fixture` builds the snapshot at the first run, and gives every test its own
copy:

```js
import { fixture } from "tinydock";

const postgres = fixture("./.tinydock/postgres", {
  pull: "postgres:17-alpine",
  exec: `docker run -d --name db -e POSTGRES_PASSWORD=secret -p 5432:5432 postgres:17-alpine
    until docker exec db pg_isready -h 127.0.0.1; do sleep 1; done`,
});

const vm = await postgres.restore();
const { host, port } = await vm.endpoint("db", 5432);
```

More about [snapshots](docs/snapshots.md) and the [Node.js API](docs/node-api.md).

## A Linux machine

A root shell in Alpine Linux, after about 3 seconds, in the folder you are in:

```sh
tinydock --shell --no-docker --share .
```

`apk add` installs what you need. Open more shells in it, or use it from scripts:

```sh
tinydock list                                          # what runs now
tinydock exec                                          # another shell
cat data.csv | tinydock exec "sort | uniq -c" > out    # one command
```

`--app` opens it in a window, and `--web` in your browser. More about the
[Linux machine](docs/linux-vm.md).

## A sandbox that an agent can use

Most sandboxes hold an agent in. This one is a lab for it: a whole computer with its own Linux
kernel, where it is root, with or without Docker. It can try anything, watch it from inside and
outside, and go back.

```sh
tinydock inspect                  # what runs, what is busy, what looks wrong
tinydock clock "2026-12-31 23:59:50"   # what happens at midnight?
tinydock inspect --watch 1m       # what leaks: memory, connections, logs, and when it is full
tinydock trace web --errors -- curl localhost:8080   # why this fails: missing files, refused connections
tinydock why web                  # why it hangs: on whom it waits, and what that one waits for
tinydock net web --seconds 5      # whom it contacts, and what was blocked
tinydock capture port 5432 --data # every packet, taken outside the machine
tinydock exec "sysctl -a"          # anything else, as root on the machine
tinydock pause                    # stop everything, with its clock, and think
tinydock checkpoint               # before the risky step. tinydock reset goes back
```

The containers need no preparation. `--json` gives data instead of text. Without `--seconds`, `trace` and
`net` go on until Ctrl-C.
`--network public` keeps the machine out of your local network, and `--network 'pypi.org:443,*.example.com:443'`
opens only these sites. `--network sink` is a fake internet: it answers every connection, lets nothing out,
and `tinydock sink` shows what was sent, HTTPS included. `tinydock guide` prints
the [guide for agents](docs/agents.md), and `tinydock guide --skill` a small skill that tells them when
to use it.

## Find out why something hangs

Everything is healthy, nothing is in the logs, and no request comes back. `tinydock why` follows the
chain to its end, through containers, locks, pipes and other machines:

```
$ tinydock why shop_orders.1
1833  python -u /shop.py  in shop_orders.1  on VM 2
  4 threads wait for data from shop_payments:80. The other end is probably at:
  906  python -u /shop.py  in shop_payments.1  on VM 1
    4 threads wait for data from shop_orders:80. The other end is probably at:
    1833  python -u /shop.py  in shop_orders.1  on VM 2
      a circle, back at 1833: each waits until another one says something
```

It only reads, so nothing is stopped or slowed down. It takes a container, a process, or a pod of
Kubernetes. [More about finding faults](docs/agents.md)

## Kubernetes and clusters

```sh
tinydock cluster --nodes 3                       # several machines, one Docker
tinydock cluster --type k3s --disk ./k3s --web   # Kubernetes, for kubectl and helm
```

Each machine uses a CPU core of its own, so containers that are busy at the same time run
faster. The first start of Kubernetes takes 3 to 10 minutes. With `--disk`, a cluster sleeps when
you stop it, and goes on in seconds. See [clusters](docs/cluster.md) and
[Kubernetes](docs/kubernetes.md).

For private IPv6 between cluster guests, see [IPv6 peers](docs/cluster.md#private-ipv6-peers-experimental).

Two machines can also reach each other without being a cluster, over a good, slow or broken line:
`tinydock link office datacenter`. See [links](docs/link.md).

## Good to know

- **Experimental.** Until version 1.0, options and formats can change with any release.
- **Tested on Linux.** The tests also run on Windows, but nobody has used it there for long yet.
  Please report what happens on Windows and macOS.
- **Only this computer can use the machine.** Web pages and other computers cannot. The programs and users
  here can, without a password, as with most local servers for development: they control the machine
  and its `--share` folder, and none of your other files. See
  [who can use it](docs/docker.md#who-can-use-the-docker-api).
- **Company proxy:** `HTTPS_PROXY` works. [Details](docs/docker.md#company-proxies)
- **Size:** about 210 MB on disk, and up to 10 GB for downloaded images, in `~/.cache/tinydock`.
- `tinydock --help` shows the options, and `--help-all` all of them.

[How it works, numbers and limits](docs/internals.md) · [Roadmap](ROADMAP.md) · [Releases](https://github.com/obegron/tinydock/releases)

## License

The code in this repository uses the MIT license (see `LICENSE`). The Bochs release that is
downloaded separately includes its LGPL and TinyEMU MIT notices. The kernel and root filesystem
contain GPL software (Linux, BusyBox, e2fsprogs) and Apache-2.0 software (Docker, containerd, runc)
under their own licenses. The terminal font of the browser console is JetBrains Mono Nerd Font
under the SIL Open Font License 1.1 (`lib/web/fonts`).
