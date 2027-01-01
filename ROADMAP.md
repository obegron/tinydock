# Roadmap

Where tinydock stands after v0.45.1, and ideas for what comes next. What each
version brought is in its [release notes](releases). The order within a list
says what seems most useful now; nothing here is a promise.

## What works

- Docker in a VM without root, with Compose (also inside the VM), `docker build` and Testcontainers
- [Snapshots](docs/snapshots.md) that start in about a second, also of a
  [started Compose project](docs/snapshots.md#keep-a-started-compose-project)
- [Several VMs as one Docker](docs/cluster.md), and [Kubernetes](docs/kubernetes.md). With `--disk`
  both sleep when you stop them and wake up in seconds, and you can start
  [copies](docs/cluster.md#start-an-app-once-and-use-copies-of-it) of what runs in them
- [Checkpoints](docs/snapshots.md#go-back-to-a-checkpoint), several with names: go back to an earlier state of the running VM in about 0.2 s, also with [a whole cluster](docs/cluster.md#go-back-to-a-checkpoint)
- A [Linux machine](docs/linux-vm.md) with shells and commands from outside, and [tools to look into it](docs/agents.md),
  also from outside: its packets, and what its kernel says while it starts
- [Limits on what containers can reach](docs/docker.md#limit-the-network), such as only some sites
- Effect's 256 PostgreSQL tests in about 35 s on a laptop with 8 cores

## Next

1. **Faster first starts of large programs.** Programs that run for a while are
   fine, but the first start of n8n, Keycloak or Elasticsearch takes 10 minutes and more.
   Most of the work is in the [emulator](https://github.com/obegron/tinydock-bochs).
   Until then, keep the started project in a snapshot or a sleeping cluster.
2. **More real Compose projects.** Tried so far: Gitea, Nextcloud, WordPress,
   Grafana with Prometheus, RabbitMQ, n8n, Elasticsearch, SeaweedFS, MongoDB,
   Kafka, Vaultwarden and Traefik. Keycloak starts too slowly.
3. **Windows and macOS.** The unit tests run on real Windows for each change, and on macOS
   when asked for. VMs, snapshots and clusters have been tried with Node.js for
   Windows, but under Wine. Longer use on real computers is missing.

## Later

- **Kubernetes:** images from `docker build` without a registry, HTTPS for
  Ingress, and trying common Helm charts.
- **MariaDB 11.4 and newer.** Its start script waits about 30 s for a server that makes a
  large key first. That is often too short; the [Docker guide](docs/docker.md#compose-builds-and-what-differs) has a way around it.
- **With the next VM image:** `rc-service docker restart`, and a port for `tinydock exec` that does not come from
  those that programs in the VM can use up. Also paths in a shared folder that are too long (from about 960 letters,
  or 100 Chinese ones, as each takes nine): they give an I/O error, and one far over the limit ends the shared folder
  for that VM (`request path too long` in `rootfs/tdio.c`). It should say `ENAMETOOLONG`, or take them.
  Also: Ctrl-C reaches a command of `tinydock exec` while its input waits, a command may have more than 1000
  arguments, and a new disk is formatted only if `blkid` finds nothing on it, with `mkfs.ext4 -b 4096`, so that
  small ones work with NBD, too. `build.sh` prepares the kernel's
  sources in a folder of their own, so that a patch that fails does not leave half of them.
  A new image makes old snapshots invalid, so this waits for other reasons.
- **Finer sleeps.** A program in the VM that sleeps for 1 ms waits up to 10 ms.

## Ideas to look into

- **Load snapshot memory on demand**, with the integrity check before use. Measure
  the first useful answer, later page faults and peak memory with real programs.
- **Save only changed memory.** Track changes while the VM runs, so that saving does not
  read all memory. Check against a full save, and measure what the tracking costs.
- **Review of the encrypted snapshot format** by someone outside the project, after the
  [internal review](docs/snapshot-security-review.md). Also key rotation at the registry,
  and not exposing kept chunks when exporting shared packs.
- **Disk faults below the file system.** `tinydock slow --disk fail` makes flushes of one container fail.
  Interrupting writes of the disk image itself is not tried yet.

## Checks when changing the emulator

Besides the tests: `tools/sha-correctness.mjs`, `tools/disk-switch.mjs`,
`tools/compression-smoke.mjs`, a cluster that sleeps and wakes, and the
[Effect suite](docs/effect-postgres.md). Compare speeds in turns on a quiet
computer, with two snapshots per version. Earlier measurements are in
[snapshot-benchmarks.md](docs/snapshot-benchmarks.md).
