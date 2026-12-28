# Several VMs as one Docker (experimental)

A VM has one CPU core. `tinydock cluster` runs several VMs behind one Docker
API, so containers that are busy at the same time run faster:

```sh
tinydock cluster                          # two VMs, data in RAM
tinydock cluster --nodes 3 --disk ./data  # three VMs that keep their data
export DOCKER_HOST=tcp://127.0.0.1:2375
docker compose up -d
```

- Without `--disk` or `--share`, the first start prepares a snapshot in
  `~/.cache/tinydock/cluster` (about 45 s). Later starts take about 2 s.
- With `--disk DIR` or `--share DIR` the VMs boot, which takes about 30 s.
  `DIR` for `--disk` holds one image per VM. Images, containers, volumes and
  networks are still there after a restart. A cluster can grow with `--nodes`,
  but not shrink. Keep the images together: they belong to one cluster.
- With `--disk`, the cluster [goes to sleep](#sleep) when you stop it, and the
  next start goes on from there in about 2 s.
- `--detach` runs it in the background, until `tinydock stop`.
- `--type k3s` makes it a [Kubernetes cluster](kubernetes.md) as well.
- `--web` or `--app` opens the dashboard. It shows all containers with their
  VM, the load of each VM, and a terminal for each VM.
- `--network` and `--mock` work as [for one VM](agents.md#a-fake-internet), and so do `tinydock network`, `mock`,
  `sink` and `record` while the cluster runs. The rules are for all its VMs together.
- `--verbose` shows which VM each container gets.
- It needs the VM image from v0.3.7 or later.

## Sleep

When you stop a cluster with `--disk`, tinydock saves the memory of the VMs in
`DIR`. The next start goes on from there, and your containers still run. Gitea
with PostgreSQL, for example, answers 2.4 s after the start. Its first start took
164 s. Stopping takes about 10 s, and the memory about 300 MB for each VM.

- Containers do not notice, except that time has passed and connections to other
  computers are gone.
- The saved memory is used once, and only if the disks have not changed since.
  Otherwise the VMs boot from their disks, and containers without a restart policy
  are stopped then. So it is after an update of Node.js, of the emulator or of the
  VM image, after a crash, with another `--mem`, `--nodes` or `--share`, and when a VM was
  shut down on its own.
- For the apps, such a boot is like one after a power cut. Databases are made for
  that, and repair themselves. To avoid it before an update, run
  `docker compose stop` first.
- `--reboot` boots the VMs, for example when something hangs.
- Files in the `--share` folder can change while the cluster sleeps. Containers
  see the new ones. Another folder needs a boot.
- With more than 3072 MiB for each VM, the cluster shuts down instead.
- The saved memory can hold passwords and keys of your apps, as the disks do.

## Start an app once, and use copies of it

Large apps start slowly in a VM. Start one once, let the cluster sleep, and
begin from there every time:

```sh
tinydock cluster --disk ./my-app -- docker compose up -d --wait
tinydock cluster --from ./my-app
```

- The command after `--` runs on this computer, with `DOCKER_HOST` set. When it
  ends, tinydock stops the cluster and exits with its result. It can also be a
  script that waits for the app, logs in or loads data. Without a command, use the
  cluster as long as you like, and stop it with Ctrl-C.
- A copy has the same running containers, data and published ports. Its changes stay
  in RAM and are gone when it stops. `./my-app` is not changed.
- Several copies can run at the same time. They publish the same ports, so give
  each an address of its own. On Linux, 127.0.0.2 and so on work without setup:

  ```sh
  tinydock cluster --from ./my-app --bind 127.0.0.2 -- ./run-tests.sh
  ```

- While copies run, `./my-app` itself cannot start, and the other way round.
- To begin from the same state and keep your changes, duplicate the folder while the
  cluster sleeps, and start that: `cp -a my-app mine`, then `--disk ./mine`. Without
  `-a` the files get new times, and the VMs boot.
- Number and size of the VMs and the `--share` folder are those of the original.
  Copies use the same folder on this computer, and can change its files.
- A copy needs the memory of the original, so after an update of tinydock or
  Node.js, start the original once with `--disk`, start its containers, and stop it.

## Go back to a checkpoint

`tinydock checkpoint` remembers all VMs of a running cluster at one moment, and `tinydock reset` takes
them back together, in 0.2 to 0.3 s with two VMs. It works as for [one VM](snapshots.md#go-back-to-a-checkpoint),
with names, `tinydock diff` and `--disk`:

```sh
tinydock checkpoint clean
npm test
tinydock diff            # what has changed, for each VM
tinydock reset clean
```

- Connections between containers stay open, also from one VM to another. A program that wrote to PostgreSQL
  in another VM all the time went on after each reset, and no row was missing or there twice. Connections
  from outside the cluster end, as with one VM.
- After you add a VM or shut one down, earlier checkpoints cannot be used any more. Shut down again a VM that
  you have added, and they can.
- It takes the memory of a checkpoint for each VM: 0.4 GB for two VMs with small containers, and several GB
  with Kubernetes.
- `tinydock pause` and `tinydock resume` stop and continue all VMs. `--vm NAME/2` does not work for these commands.

## Add and shut down VMs while it runs

Use the buttons on the dashboard, or these commands in another terminal:

```sh
tinydock cluster ls        # --vm NAME, if several clusters run
tinydock cluster add       # ready after about 25 s
tinydock cluster stop 3    # VM 3 and its containers
tinydock cluster start 3
```

- New containers can use an added VM at once. Those that run already stay where
  they are.
- With `--disk`, a VM that is shut down keeps its containers, volumes and images
  on its disk. They are back after `start`, and the containers are stopped then.
  Until then, tinydock refuses to create containers or volumes with the same
  names. The next `tinydock cluster --disk DIR` starts all VMs.
- Without `--disk`, everything on that VM is lost.
- `tinydock pause --vm NAME/2` stops one VM at once, like a machine that is lost, and `tinydock resume` brings it back.
- VM 1 manages the cluster and runs as long as the cluster does. A cluster has
  at most 8 VMs.

## How it works

The VMs are nodes of a Docker swarm on one relay. A proxy
(`lib/cluster/proxy.mjs`) puts each new container on the least busy VM.

- Containers that share a volume or a network namespace stay together. A
  volume exists on one VM. A new one gets its place with its first container.
- Containers that mount a path from inside the VM go to the first VM. The
  folder from `--share` is on all of them, so with `--share .` a compose file
  can mount `./config` and still use every VM.
- Networks become attachable overlay networks, which reach across the VMs.
- A container that mounts `/var/run/docker.sock`, such as Traefik, gets a socket that
  leads to this proxy, so it sees the containers on all VMs.
- Pulled images go to every VM. Others are copied when a container needs them,
  and again after a new build. Services of `docker service` and
  `docker stack` are placed by the swarm, which needs a registry for images from `docker build`, as everywhere. Without one:
  `docker save shop:1 | tinydock exec --vm NAME/2 docker load`.

## Results

Measured 2026-12-22 with 3 GiB VMs, one run each, with both sizes running at
the same time:

| Compose project | One VM | Two VMs |
|---|---|---|
| Two new PostgreSQL servers, until healthy | 170 s | 87 s |
| Web app, PostgreSQL and Redis, 8 requests at a time | 1.35 and 1.50/s | 2.37 and 2.45/s |
| The same, one request at a time | 1.16/s | 1.42/s |
| The same project, until healthy | 92 s | 89 s |

## Limits

- One container never uses more than one core.
- Containers on Docker's default `bridge` network cannot reach each other
  across VMs. Compose makes its own network, so this affects plain `docker run`.
- A published port does not reach a program that listens only on its container's
  address in the project network, because it arrives through a second one, as in
  any Docker swarm. SeaweedFS does this: start it with `-ip.bind=0.0.0.0`.
- `docker service` and `docker stack` work, and published ports of services are on your computer
  too. Swarm downloads their images inside each VM, which takes longer than `docker pull` here.
- Inside a VM, ask for a published port of a service at `127.0.0.1`, not at `localhost`. Many programs try IPv6 (`::1`)
  first there. Something accepts that connection, but no answer comes. On your computer, both work.
# Several VMs as one Docker (experimental)

A VM has one CPU core. `tinydock cluster` runs several VMs behind one Docker
API, so containers that are busy at the same time run faster:

```sh
tinydock cluster                          # two VMs, data in RAM
tinydock cluster --nodes 3 --disk ./data  # three VMs that keep their data
export DOCKER_HOST=tcp://127.0.0.1:2375
docker compose up -d
```

- Without `--disk` or `--share`, the first start prepares a snapshot in
  `~/.cache/tinydock/cluster` (about 45 s). Later starts take about 2 s.
- With `--disk DIR` or `--share DIR` the VMs boot, which takes about 30 s.
  `DIR` for `--disk` holds one image per VM. Images, containers, volumes and
  networks are still there after a restart. A cluster can grow with `--nodes`,
  but not shrink. Keep the images together: they belong to one cluster.
- With `--disk`, the cluster [goes to sleep](#sleep) when you stop it, and the
  next start goes on from there in about 2 s.
- `--detach` runs it in the background, until `tinydock stop`.
- `--type k3s` makes it a [Kubernetes cluster](kubernetes.md) as well.
- `--web` or `--app` opens the dashboard. It shows all containers with their
  VM, the load of each VM, and a terminal for each VM.
- `--network` and `--mock` work as [for one VM](agents.md#a-fake-internet), and so do `tinydock network`, `mock`,
  `sink` and `record` while the cluster runs. The rules are for all its VMs together.
- `--verbose` shows which VM each container gets.
- It needs the VM image from v0.3.7 or later.

## Sleep

When you stop a cluster with `--disk`, tinydock saves the memory of the VMs in
`DIR`. The next start goes on from there, and your containers still run. Gitea
with PostgreSQL, for example, answers 2.4 s after the start. Its first start took
164 s. Stopping takes about 10 s, and the memory about 300 MB for each VM.

- Containers do not notice, except that time has passed and connections to other
  computers are gone.
- The saved memory is used once, and only if the disks have not changed since.
  Otherwise the VMs boot from their disks, and containers without a restart policy
  are stopped then. So it is after an update of Node.js, of the emulator or of the
  VM image, after a crash, with another `--mem`, `--nodes` or `--share`, and when a VM was
  shut down on its own.
- For the apps, such a boot is like one after a power cut. Databases are made for
  that, and repair themselves. To avoid it before an update, run
  `docker compose stop` first.
- `--reboot` boots the VMs, for example when something hangs.
- Files in the `--share` folder can change while the cluster sleeps. Containers
  see the new ones. Another folder needs a boot.
- With more than 3072 MiB for each VM, the cluster shuts down instead.
- The saved memory can hold passwords and keys of your apps, as the disks do.

## Start an app once, and use copies of it

Large apps start slowly in a VM. Start one once, let the cluster sleep, and
begin from there every time:

```sh
tinydock cluster --disk ./my-app -- docker compose up -d --wait
tinydock cluster --from ./my-app
```

- The command after `--` runs on this computer, with `DOCKER_HOST` set. When it
  ends, tinydock stops the cluster and exits with its result. It can also be a
  script that waits for the app, logs in or loads data. Without a command, use the
  cluster as long as you like, and stop it with Ctrl-C.
- A copy has the same running containers, data and published ports. Its changes stay
  in RAM and are gone when it stops. `./my-app` is not changed.
- Several copies can run at the same time. They publish the same ports, so give
  each an address of its own. On Linux, 127.0.0.2 and so on work without setup:

  ```sh
  tinydock cluster --from ./my-app --bind 127.0.0.2 -- ./run-tests.sh
  ```

- While copies run, `./my-app` itself cannot start, and the other way round.
- To begin from the same state and keep your changes, duplicate the folder while the
  cluster sleeps, and start that: `cp -a my-app mine`, then `--disk ./mine`. Without
  `-a` the files get new times, and the VMs boot.
- Number and size of the VMs and the `--share` folder are those of the original.
  Copies use the same folder on this computer, and can change its files.
- A copy needs the memory of the original, so after an update of tinydock or
  Node.js, start the original once with `--disk`, start its containers, and stop it.

## Go back to a checkpoint

`tinydock checkpoint` remembers all VMs of a running cluster at one moment, and `tinydock reset` takes
them back together, in 0.2 to 0.3 s with two VMs. It works as for [one VM](snapshots.md#go-back-to-a-checkpoint),
with names, `tinydock diff` and `--disk`:

```sh
tinydock checkpoint clean
npm test
tinydock diff            # what has changed, for each VM
tinydock reset clean
```

- Connections between containers stay open, also from one VM to another. A program that wrote to PostgreSQL
  in another VM all the time went on after each reset, and no row was missing or there twice. Connections
  from outside the cluster end, as with one VM.
- After you add a VM or shut one down, earlier checkpoints cannot be used any more. Shut down again a VM that
  you have added, and they can.
- It takes the memory of a checkpoint for each VM: 0.4 GB for two VMs with small containers, and several GB
  with Kubernetes.
- `tinydock pause` and `tinydock resume` stop and continue all VMs. `--vm NAME/2` does not work for these commands.

## Add and shut down VMs while it runs

Use the buttons on the dashboard, or these commands in another terminal:

```sh
tinydock cluster ls        # --vm NAME, if several clusters run
tinydock cluster add       # ready after about 25 s
tinydock cluster stop 3    # VM 3 and its containers
tinydock cluster start 3
```

- New containers can use an added VM at once. Those that run already stay where
  they are.
- With `--disk`, a VM that is shut down keeps its containers, volumes and images
  on its disk. They are back after `start`, and the containers are stopped then.
  Until then, tinydock refuses to create containers or volumes with the same
  names. The next `tinydock cluster --disk DIR` starts all VMs.
- Without `--disk`, everything on that VM is lost.
- `tinydock pause --vm NAME/2` stops one VM at once, like a machine that is lost, and `tinydock resume` brings it back.
- VM 1 manages the cluster and runs as long as the cluster does. A cluster has
  at most 8 VMs.

## How it works

The VMs are nodes of a Docker swarm on one relay. A proxy
(`lib/cluster/proxy.mjs`) puts each new container on the least busy VM.

- Containers that share a volume or a network namespace stay together. A
  volume exists on one VM. A new one gets its place with its first container.
- Containers that mount a path from inside the VM go to the first VM. The
  folder from `--share` is on all of them, so with `--share .` a compose file
  can mount `./config` and still use every VM.
- Networks become attachable overlay networks, which reach across the VMs.
- A container that mounts `/var/run/docker.sock`, such as Traefik, gets a socket that
  leads to this proxy, so it sees the containers on all VMs.
- Pulled images go to every VM. Others are copied when a container needs them,
  and again after a new build. Services of `docker service` and
  `docker stack` are placed by the swarm, which needs a registry for images from `docker build`, as everywhere. Without one:
  `docker save shop:1 | tinydock exec --vm NAME/2 docker load`.

## Results

Measured 2026-12-22 with 3 GiB VMs, one run each, with both sizes running at
the same time:

| Compose project | One VM | Two VMs |
|---|---|---|
| Two new PostgreSQL servers, until healthy | 170 s | 87 s |
| Web app, PostgreSQL and Redis, 8 requests at a time | 1.35 and 1.50/s | 2.37 and 2.45/s |
| The same, one request at a time | 1.16/s | 1.42/s |
| The same project, until healthy | 92 s | 89 s |

## Limits

- One container never uses more than one core.
- Containers on Docker's default `bridge` network cannot reach each other
  across VMs. Compose makes its own network, so this affects plain `docker run`.
- A published port does not reach a program that listens only on its container's
  address in the project network, because it arrives through a second one, as in
  any Docker swarm. SeaweedFS does this: start it with `-ip.bind=0.0.0.0`.
- `docker service` and `docker stack` work, and published ports of services are on your computer
  too. Swarm downloads their images inside each VM, which takes longer than `docker pull` here.
