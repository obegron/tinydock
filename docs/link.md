# Let two VMs reach each other

Two VMs that run, such as an office and a data centre, a client and a server, or an attacker and a victim:

```sh
tinydock --detach --name office --port 0
tinydock --detach --name datacenter --port 0
tinydock link office datacenter
# [tinydock] office (10.0.2.101) and datacenter (10.0.2.102) are linked: a normal line

tinydock exec --vm office "curl http://datacenter/"
```

Programs and containers in `office` find the other as `datacenter`, and the other way round. Published
ports of containers are open to it. Nothing has to start again, and it also works for copies of a snapshot.
A VM can have links to several others. Each then has one address for all of them, which it keeps until it stops.

This is not a [cluster](cluster.md): each VM has its own Docker, its own containers and its own rules for the
internet. For one Docker on several VMs, use a cluster. Clusters cannot have links.

## A bad line

Each command describes the whole line. Give it again to change the line while connections are open:

```sh
tinydock link office datacenter --network 200ms --loss 1%    # answers take 200 ms longer
tinydock link office datacenter --rate 2mbit                 # each way
tinydock link office datacenter --cut                        # nothing passes, and nobody is told
tinydock link office datacenter                              # a normal line again
tinydock link office datacenter --off                        # no link any more
tinydock link                                                # which there are. For programs: --json
```

`tinydock slow` does the same for a single container. `tinydock capture --vm office` shows the packets of a link too.

## A firewall between them

```sh
tinydock link attacker victim --ports 80,443                 # the first reaches only these in the second
tinydock link office datacenter --ports 443 --back 5432      # and what the second reaches in the first
```

With `--ports`, the second cannot begin a connection to the first unless `--back` allows it. The rest gives no answer,
as behind a firewall. The firewall is outside both VMs, so nobody inside can change it. Ping passes unless the list is `none`.

## Go back to a checkpoint

- **One alone:** `tinydock checkpoint` and `tinydock reset` as always. Connections between the VMs end at the reset,
  and the other one notices that at once. With `--cut` it does not.
- **All that are linked:** `tinydock checkpoint --linked`, then `tinydock reset --linked`. They go back together, and
  connections between them go on. A program that wrote numbers to the other VM all the time lost none.

## Good to know

- Docker's API in a VM (port 2375) has no password, so it stays closed for the other VMs, also with `--ports 2375`.
- A VM with `--network none` can have links. Programs in the other one could pass things on for it.
- The link ends when one of the two stops. Link them again when it is back.
- In a trial, 30 MB took 4 seconds. Only IPv4 passes.
