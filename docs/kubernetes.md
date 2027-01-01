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
- The first start prepares a snapshot, which took 3 to 7 minutes on a laptop. Later
  starts take about 20 s. `tinydock cluster --type k3s --prepare` only makes the snapshot, and with
  `--dry-run` it only tells whether it is there. Each `--nodes` and `--mem` has its own.
- `KUBECONFIG` is a file of its own; `~/.kube/config` stays as it is. With
  another `--port` or `--bind`, its name ends in those. It disappears
  when the cluster stops.
- In a shell in VM 1 (`tinydock exec --vm k3s/1`), `kubectl` works too, with the files of that VM.
- `DOCKER_HOST` works as for the [other type of cluster](cluster.md). Images from
  `docker build` are not in Kubernetes: push them to a registry first.
- Each VM gets 3 GiB of RAM by default. Leave out `--no-jit`: k3s has time limits
  that are hard to meet with it.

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
- When port 8080 is in use, tinydock chooses another and prints it. `--ingress-port` sets it.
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

- The first start takes several minutes (7 on a laptop).
- When you stop the cluster, it goes to sleep: tinydock saves the memory of the
  VMs in `DIR`, a few hundred MB, and the next start goes on from there. That
  took about 10 s to stop and 7 to 20 s to start. Pods do not notice, except
  that time has passed and connections to other computers are gone.
- The saved memory is used once, and only if the disks have not changed since.
  Otherwise Kubernetes starts anew from the disks, which takes minutes. So it is
  after an update of tinydock or Node.js, after a crash, with another `--mem` or
  `--nodes`, with another `--share`, when a VM was shut down on its own, and every six
  months, to renew certificates.
- `--reboot` starts Kubernetes anew, for example when something hangs.
- The saved memory can hold passwords and keys of your apps, as the disks do.

A `PersistentVolumeClaim` works without a storage class of your own. Its volume
is a folder on the VM where the pod first runs, so the pod always runs there. While
that VM is shut down, the pod waits. Without `--disk`, volumes are lost at exit.

A directory belongs to one type of cluster.

## Use copies of a cluster

Set up a cluster once, stop it, and start copies of it with everything that runs
in it. Their changes stay in RAM, so each begins from the same state:

```sh
tinydock cluster --type k3s --disk ./my-cluster        # apply your apps, then Ctrl-C
tinydock cluster --from ./my-cluster -- ./run-tests.sh
```

The command gets `KUBECONFIG` and `DOCKER_HOST`. Several copies can run at the same
time, each with an address of its own: `--bind 127.0.0.2` and so on. Ports of
services are at that address. The ingress stays on `127.0.0.1`, and takes another port
when 8080 is in use. [More about copies](cluster.md#start-an-app-once-and-use-copies-of-it)

## Use files from your computer

With `--share DIR`, pods on every VM can mount that folder, or one inside it, from
`/mnt/host`:

```yaml
volumes:
  - name: site
    hostPath: { path: /mnt/host/site }
```

Changes on either side show up on the other within about a second.

## Get images before pods need them

```sh
tinydock cluster pull node:24-alpine redis:7-alpine
```

It gets them on all VMs that run. This also works after [`tinydock clock`](agents.md#move-the-clock).

## Find out what is wrong

```sh
tinydock why POD                     # or a deployment: what it waits for, also in pods on other VMs
tinydock inspect --vm k3s/1          # what the VM of a node is busy with
tinydock checkpoint                  # and tinydock reset, for the whole cluster together
```

- The ingress asks up to three times when a pod refuses a `GET`, so it hides some of the faults of a
  service. To count them, ask the service itself: `kubectl port-forward` always takes the same pod, so use its
  `NodePort`, or a pod in the cluster.
- Each node has one emulated core. When a drain or a release starts many pods there at once, probes and requests
  with short limits can fail. A `PodDisruptionBudget` lets them move one at a time.
- A pod that a service lists is not always one that answers. Without a `readinessProbe`, it gets requests as
  soon as it runs, which can be long before its program listens.

- When this computer is very busy, Kubernetes can miss its own deadlines and end. Docker in the VM starts it again, as
  systemd does on a server. Without the server on VM 1, `kubectl` gets no answer for about 2 minutes, and for 5 to 15
  minutes when other programs need the computer. Pods keep running meanwhile. When a node ends, its pods start again too,
  which took half a minute. The containers are `k3s-server`, `k3s-1`, `k3s-2` and so on in the Docker of their VMs,
  and `docker stop` keeps one stopped.
- The name server of the cluster runs in VM 1. While other programs keep that VM's core busy, looking up a name can take
  seconds: up to 10 s in a test with one such program, and less than 0.4 s without it. Give clients more time than
  that, or keep heavy pods off VM 1.
- A pod that ends at once can lose requests that are on their way to it. In one test, 11 of 12 releases lost 1 to 3 of
  about 170 requests. With `preStop: { sleep: { seconds: 15 } }`, none of 12 did.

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
