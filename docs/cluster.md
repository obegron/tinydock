# Several VMs as one Docker (experimental)

A VM has one CPU. `lib/cluster` joins several VMs in a Docker swarm, saves
them together and restores them behind one Docker API. There is no command for
it yet.

- `saveCluster(dir, { dist, nodes, mem, pull, prepare })` boots the VMs, joins
  them, pulls the images into each and saves them.
- `restoreCluster(dir, { dist, bind })` returns `{ dockerHost, close }`.

The proxy (`lib/cluster/proxy.mjs`) puts each new container on the VM with the
fewest. Containers that share a volume or a network namespace stay together,
and containers with a bind mount go to the first VM. Networks become
attachable overlay networks. An image that only one VM has is copied when a
container needs it on another.

Measured 2026-12-22 with 3 GiB VMs, one run each, with both sizes running at
the same time:

| Compose project | One VM | Two VMs |
|---|---|---|
| Two new PostgreSQL servers, until healthy | 170 s | 87 s |
| Web app, PostgreSQL and Redis, 8 requests at a time | 1.35 and 1.50/s | 2.37 and 2.45/s |
| The same, one request at a time | 1.16/s | 1.42/s |
| The same project, until healthy | 92 s | 89 s |

Not done: the dashboard, disks, host folders on other VMs, containers that
reach each other through published ports or the default bridge network, and
checks that two containers do not publish the same port on different VMs.

`vendor/rootlessrelay` is a copy of rootlessRelay with one change: a VM gets
the free address it asks for. Replace it with the npm package once a release
has that change.
