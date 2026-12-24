# Kubernetes (experimental)

`tinydock cluster --type k3s` runs [k3s](https://k3s.io), a small Kubernetes, on
several VMs. `kubectl` and `helm` run on your computer as usual:

```sh
tinydock cluster --type k3s --app       # two VMs, with a dashboard
export KUBECONFIG=~/.cache/tinydock/k3s/kubeconfig
kubectl apply -f app.yaml
```

- VM 1 runs the Kubernetes server, and pods like the other VMs. There is only
  ever one server. `--nodes 1` works too.
- The first start prepares a snapshot, which took 11 minutes on a laptop. Later
  starts take about 20 s.
- `KUBECONFIG` is a file of its own; `~/.kube/config` stays as it is. With
  another `--docker-port`, its name ends in that port. It disappears when the
  cluster stops.
- `DOCKER_HOST` works as for the [other type of cluster](cluster.md). Images from
  `docker build` are not in Kubernetes: push them to a registry first.
- Each VM gets 3 GiB of RAM by default, and `--jit` is on. `TINYDOCK_JIT=0` turns
  it off, but k3s has time limits that are then hard to meet.

## Reach your app

| | On your computer |
|---|---|
| Ingress with the host `app.localhost` | `http://app.localhost:8080/` |
| Service of type `LoadBalancer`, port 9000 | `127.0.0.1:9000` |
| Service of type `NodePort` | `127.0.0.1:<node port>` |

- tinydock serves the ingresses itself, outside the VMs, so they need no ingress
  controller. It takes those without a class, and those of the class `tinydock` or
  `traefik`. WebSockets work, HTTPS does not. For a service that is only inside
  the cluster it adds a second one with a node port, named `td-<service>`.
- When port 8080 is in use, tinydock chooses another and prints it.
- Browsers and `curl` find every name under `.localhost` on your computer. Other
  programs may need the header `Host: app.localhost`.

## The dashboard

`--app` or `--web` shows deployments, pods, services and ingresses. You can change
the number of pods, restart a deployment, read logs and open a shell in a pod.

## Add and shut down VMs

`tinydock cluster ls`, `add`, `stop N` and `start N`, and the buttons on the
dashboard, work as [described for swarm](cluster.md#add-and-shut-down-vms-while-it-runs).

- An added VM is a node after about two minutes.
- Before a VM shuts down, Kubernetes moves its pods to others. An app with one pod
  is away until the new pod runs.

## Keep the data

With `--disk DIR`, Kubernetes keeps its objects, images and volumes in `DIR`.
Everything is back after a restart. Such a cluster boots without a snapshot: on a
laptop, the first start took 10 minutes and the next one 6 minutes.

A `PersistentVolumeClaim` works without a storage class of your own. Its volume
is a folder on the VM where the pod first runs, so the pod always runs there. While
that VM is shut down, the pod waits. Without `--disk`, volumes are lost at exit.

A directory belongs to one type of cluster.

## How it works

- k3s checks passwords in a way that is slow on purpose, for every request, and
  gives up on an answer after 10 s. An emulated CPU is too slow for that. So the
  server runs apart from the node on VM 1, and tinydock makes the passwords of the
  nodes: 128 random bits, with a cheap check (`lib/cluster/k3s.mjs`).
- Images come through a mirror on your computer (`lib/cluster/mirror.mjs`). It
  downloads and decompresses the layers, and containerd reads them over 9p, not
  over the network of the VM. Private images come from their registry directly.
- Not included: Traefik, the k3s load balancer, metrics-server (`kubectl top`)
  and network policies.
