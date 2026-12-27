# Roadmap

Where tinydock stands after v0.30.0, and ideas for what comes next. What each
version brought is in its [release notes](releases). The order within a list
says what seems most useful now; nothing here is a promise.

## What works

- Docker in a VM without root, with Compose, `docker build` and Testcontainers
- [Snapshots](docs/snapshots.md) that start in about a second, also of a
  [started Compose project](docs/snapshots.md#keep-a-started-compose-project)
- [Several VMs as one Docker](docs/cluster.md), and [Kubernetes](docs/kubernetes.md). With `--disk`
  both sleep when you stop them and wake up in seconds, and you can start
  [copies](docs/cluster.md#start-an-app-once-and-use-copies-of-it) of what runs in them
- [Checkpoints](docs/snapshots.md#go-back-to-a-checkpoint), several with names: go back to an earlier state of the running VM in about 0.2 s, also with [a whole cluster](docs/cluster.md#go-back-to-a-checkpoint)
- A [Linux machine](docs/linux-vm.md) with shells and commands from outside, and [tools to look into it](docs/agents.md),
  also from outside: its packets, and what its kernel says while it starts
- [Limits on what containers can reach](docs/docker.md#limit-the-network), such as only some sites
- Effect's 256 PostgreSQL tests in about 38 s on a laptop with 8 cores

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

From user tests with firewalls, cgroups, kernel settings and a hanging swarm, most useful first:

- **Wait until a server really answers.** Docker says that a service runs while the
  program in it is still starting, which takes long here.
- **Commands in the background**, and a way to wait for their end.
- **The packets of one container**, with `tinydock capture`, also those between containers.
- **Networks that stay silent.** An address that `--network` does not allow is refused
  at once. Many routers do not answer, and programs behave differently then.

## Later

- **Kubernetes:** images from `docker build` without a registry, HTTPS for
  Ingress, and trying common Helm charts.
- **MariaDB 11.4 and newer.** Its start script waits about 30 s for a server that makes a
  large key first. That is often too short; the [Docker guide](docs/docker.md#compose-builds-and-what-differs) has a way around it.
- **Finer sleeps.** A program in the VM that sleeps for 1 ms waits up to 10 ms.

## Ideas to look into

- **Load snapshot memory on demand**, with the integrity check before use. Measure
  the first useful answer, later page faults and peak memory with real programs.
- **Save only changed memory.** Track changes while the VM runs, so that saving does not
  read all memory. Check against a full save, and measure what the tracking costs.
- **Review of the encrypted snapshot format** by someone outside the project, after the
  [internal review](docs/snapshot-security-review.md). Also key rotation at the registry,
  and not exposing kept chunks when exporting shared packs.
- **Disk faults.** Interrupt writes and make flushes fail on throwaway images. Check
  that the VM sees the errors and that the order of writes holds.

## Checks when changing the emulator

Besides the tests: `tools/sha-correctness.mjs`, `tools/disk-switch.mjs`,
`tools/compression-smoke.mjs`, a cluster that sleeps and wakes, and the
[Effect suite](docs/effect-postgres.md). Compare speeds in turns on a quiet
computer, with two snapshots per version. Earlier measurements are in
[snapshot-benchmarks.md](docs/snapshot-benchmarks.md).
