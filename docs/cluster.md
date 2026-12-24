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
- With `--disk DIR` or `--share DIR` the VMs boot, which takes about 33 s.
  `DIR` for `--disk` holds one image per VM. Images, containers, volumes and
  networks are still there after a restart. A cluster can grow with `--nodes`,
  but not shrink. Keep the images together: they belong to one cluster.
- `--type k3s` makes it a [Kubernetes cluster](kubernetes.md) as well.
- `--web` or `--app` opens the dashboard. It shows all containers with their
  VM, the load of each VM, and a terminal for each VM.
- `--verbose` shows which VM each container gets.
- It needs the VM image from v0.3.7 or later.

## Add and shut down VMs while it runs

Use the buttons on the dashboard, or these commands in another terminal:

```sh
tinydock cluster ls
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
- Pulled images go to every VM. Others are copied when a container needs them.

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
- A container that mounts `/var/run/docker.sock` sees only the first VM.
- `docker service` and `docker stack` are not supported: the kernel has no IPVS.
