# A sandbox that an agent can use

Most sandboxes hold an agent in. tinydock gives it a lab: a whole Linux computer to install on,
break, watch from inside and outside, and take back in a fraction of a second. Nothing on your
computer changes, except in a folder that you share.

The same tools help people who want to know what a container is doing.

`tinydock guide` prints this page. An agent has to know that tinydock is there. For those that read
skills, such as Claude Code, this puts one into your project:

```sh
mkdir -p .claude/skills/tinydock && tinydock guide --skill > .claude/skills/tinydock/SKILL.md
```

For others, a line in `AGENTS.md` is enough: "To run containers, or to try anything as root on a Linux
computer of its own, use tinydock. Read `tinydock guide` first."

## What you have

A complete computer, not a container. It has its own Linux kernel, processes, network, disk and
clock, and you are root on all of it. Docker is one program that runs there. No admin rights and no
Docker are needed on your computer.

| You want to | Use |
|---|---|
| Run containers | `docker`, which reaches the machine through `DOCKER_HOST` |
| Do anything else on the machine, as root | `tinydock exec "COMMAND"`: `apk add`, `sysctl`, `ip`, `iptables`, `mount`, `dmesg` |
| Have only a Linux machine | `tinydock --no-docker`, ready after 3 seconds |
| Look at it from outside, whatever runs in it | `tinydock capture` for its network, `--boot-log` for its kernel |
| Change how its kernel starts | `--kernel-args "mem=256M"` |
| Undo everything, also changes to the system | `tinydock checkpoint` and `tinydock reset` |

`strace`, `tcpdump`, `iptables` and BusyBox are there from the start. `apk add` brings the rest, such as
`gdb` or `python3`.

So it is also the place for what a container cannot do or should not: an installer that wants root,
firewall rules, a full disk, little memory, or a kernel setting that may not start.

**It does not start like a server.** Its first program is a small script of tinydock, not OpenRC or systemd. It ignores
`/etc/fstab` and services, and `reboot` does nothing (`reboot -f` ends the VM, like a power cut): use `tinydock stop` and a new start. Without `--disk`,
`/` is not an ordinary file system either. For tests of locks or `fsync`, use `--disk FILE` and a folder in `/mnt/data`, which is ext4.
To try how a certain distribution boots, with its own kernel or disk image, a full VM such as QEMU is the better tool.
For services of systemd, see [below](#services-with-systemd).

## Start

```sh
eval "$(tinydock --detach --name lab --network public)"   # ready after about 15 seconds
docker compose up -d                                      # DOCKER_HOST is set
tinydock wait                                             # until the servers in it really answer
tinydock stop lab                                         # at the end
```

`--detach` returns when the VM is ready, and prints the line that sets `DOCKER_HOST`. If you have a new
shell for every command, begin each one that uses Docker with `eval "$(tinydock env lab)";`. If port
2375 is in use, add `--port 0` for a free one. With several VMs, each command takes `--vm NAME`. Without it, a command is for
the VM that `DOCKER_HOST` names, or for the only one. It never guesses. Commands about a whole VM also take the
name alone: `tinydock inspect lab`.

For one command, this does everything and exits with its result:

```sh
tinydock -- npm test
```

If port 2375 is in use, the command gets a free one in `DOCKER_HOST`.

For a plain Linux machine, leave Docker out. It is Alpine Linux 3.23, ready after 3 seconds:

```sh
tinydock --detach --no-docker --name box --disk ./box.img   # --disk keeps the whole system
tinydock exec "apk add build-base gdb"                      # programs, settings and files stay
tar c src | tinydock exec "tar x -C /root"                  # copies a folder into it
tinydock stop box
tinydock start box                                          # tomorrow, with the same options
```

`tinydock stop box --power-cut` pulls the plug instead, for example to see what a database or a backup makes of it.
`tinydock list --all` also shows machines that have stopped. With Docker, `--disk` keeps images,
containers and volumes.

It is an emulator. Starting containers takes seconds, and programs that compute a lot take many
times longer than usual. Code gets faster once it has run for a second or two. Allow for this in timeouts.
`tinydock inspect` tells slow from stuck.

Docker calls a container running as soon as its program starts, and here the server in it can need many more
seconds. So use `tinydock wait` in the place of `sleep`: for all, or `tinydock wait web 5432 http://localhost:8080/health -- npm test`.
If it gives up, it says what is missing, such as a server that listens only on 127.0.0.1 in its container.

Something that works at first and fails after hours is often a leak. While it gets its usual requests,
`tinydock inspect --watch 1m` shows what grows in each container, and when it reaches its limit:

```
CONTAINER  WHAT            FIRST    NOW      A MINUTE  LIMIT       FULL IN
leaky      memory          7.9 MiB  21 MiB   +26 MiB   100 MiB     3 min
leaky      tmpfs /var/log  196 KiB  1.6 MiB  +2.8 MiB  12 MiB      3 min
leaky      connections     6        66       +119.7    none known
```

A program that has just started grows for a while, so look twice. A database has its own limit of connections.

A machine takes more of this computer's memory than its `--mem`: up to 350 MiB for faster code, and what each
checkpoint takes. `tinydock list` shows it under USES. Images are in the memory of the machine too, unless it has a
`--disk`: with `--mem 800m` there is room for about 390 MiB.


### In a strict sandbox

tinydock needs no root, no KVM and no Docker, but it must be allowed to start processes, to write to the home folder
(or another one that `HOME` names), and to open ports on 127.0.0.1. The first start downloads from GitHub. Unix sockets are not needed: where
they are forbidden, tinydock uses a port and a key that only your user can read. If each command runs in a network of its
own, later commands cannot reach the VM. Then do everything in one: `tinydock -- sh -c "..."`.

To see how the commands work together, `tinydock learn 3 --play` starts a machine, runs a short lesson by itself and stops it. `tinydock learn --list` shows
the lessons.

## Try, and go back

```sh
tinydock checkpoint          # 1 to 2 s: containers, volumes, memory, running programs
docker exec db psql -U postgres -c 'drop table users'
tinydock reset               # 0.2 s: everything is as it was, as often as you like
```

With names there can be several, such as `tinydock checkpoint clean` and `tinydock reset clean`. They are in the
memory of your computer beside `--mem`: 100 MB, or up to 2 GB when the VM has read a lot, and a further one only
what is different. For states to keep, see [snapshots](snapshots.md).

## Make things go wrong

```sh
tinydock exec "mount -t tmpfs -o size=30m full /opt"                 # only 30 MB of space in /opt
tinydock exec "iptables -I OUTPUT -o eth0 ! -d 10.0.2.2 -j REJECT"   # no network, but exec still works
tinydock exec "date -s '2027-01-01'"                                 # another day, for up to two minutes
tinydock --detach --no-docker --mem 128m                             # little memory, from the start
tinydock reset                                                       # everything as before
```

A firewall on the way often gives no answer at all, and programs then wait instead of failing at once.
`tinydock network public,silent` does that for all addresses that are not allowed, and `tinydock network silent` for everything.

The iptables line is for the machine itself. For containers: `docker network disconnect bridge web`.
Something that takes long can run on without you:
`tinydock exec --detach sh /root/test.sh`. It says where the output is, and the last line there has the exit code.

## Look inside

| To know | Use |
|---|---|
| What runs, what is busy, what looks wrong | `tinydock inspect`, `--json` for all processes |
| Why a program hangs: what it waits for, and who has that | `tinydock why web`, or `tinydock why PID` |
| What a program does now | `tinydock trace web --seconds 5`, `--json` for one object per line |
| Why a request fails: missing files, refused connections | `tinydock trace web --errors -- curl -s localhost:8080/orders` |
| Why it fails when it starts | `tinydock trace web --errors --restart --seconds 10` |
| Where its time goes | `tinydock trace web --count --seconds 5` |
| Whom it contacts, and what was refused | `tinydock net web --seconds 10`, `--json` for one object per line |
| Every packet, and what it carries | `tinydock capture tcp port 5432 --data`, `-w FILE` for Wireshark |
| What has changed since the checkpoint: files, packages, firewall, ports, processes | `tinydock diff`. What a second run of a script changes: `tinydock checkpoint once` before it, and `tinydock diff once` after |
| How a program behaves when a service answers, fails or is slow | `--mock FILE` at the start, `tinydock mock` later |
| Real answers of a service, to use again without it | `tinydock record FILE -- COMMAND`, then `tinydock mock FILE` |
| What a program would send, without letting it out | `--network sink` at the start, then `tinydock sink --data` |
| Why the VM does not start | `tinydock --boot-log` |
| Anything else, as root in the VM | `tinydock exec "dmesg \| tail"` |

The containers need no preparation and no tools of their own, so this works with images that
have no shell. `trace` and `net` see only what happens while they run. So give them the command that
causes it after `--`: it begins when they watch, and they end with it and with its exit code. Its
output goes to stderr. Programs often hide the reason for a failure, and `--errors` shows it.

`inspect` ends with what looks wrong:

```
lab: up 24 s, CPU 9%, memory 177 MiB of 1495 MiB, Docker's data 1 MiB of 748 MiB

CONTAINER  STATUS                    CPU  MEMORY  PROCESSES  PORTS
web        Up 7 seconds              0%   9 MiB   2          80/tcp
job        Exited (3) 2 seconds ago  0%   0 MiB   0
...
Look at:
  container job ended with exit code 3: docker logs job
```

For copying files without `--share`: `tinydock exec "cat > /root/data.csv" < data.csv`, and the other way
around `tinydock exec "cat /root/out.csv" > out.csv`.

In a machine without Docker, use `tinydock trace --pid PID` with a number from `tinydock inspect`, and
`tinydock net` for the whole machine.

`net` shows each connection with the name that was looked up:

```
08:49:28  app               open       db:5432
08:49:28  app               open       example.com:80 (172.66.147.243)
08:49:28  DNS               no name    example.org
08:49:28  app               refused    1.1.1.1:80
```

"no answer" means that nobody has answered for a second. The connection can still open later.

### Why it hangs

`tinydock why` follows what a program waits for up to the end, through other containers, and other machines of a cluster:

```
$ tinydock why app
1044  python app.py  in app
  waits for data from orders:9000, which has not read 21 bytes that were sent to it. The other end is at:
  940  python orders.py  in orders
    waits for a lock on /data/db.lock. This one has it:
    891  python backup.py  in backup
      it sleeps by itself, 513.6 s more
```

It knows locks on files, connections, pipes, named pipes, child processes, paused containers, and circles of
these. "Probably" marks what is concluded and not read from the kernel. Run it while the program hangs; it changes nothing.
Two sides that only wait for each other's next message are a normal, idle connection. Locks in a
database are not visible to the kernel: ask it, such as `pg_stat_activity` in PostgreSQL.

## Watch the network from outside

`tinydock capture` takes the packets where the machine's network card ends, outside of it. Nothing
has to run or change in the VM, and root in the VM can neither see nor stop it. Only with `--container`,
tcpdump runs in the VM. It understands the
usual filters of tcpdump:

```sh
tinydock capture port 53 or host example.com -- docker exec web wget -qO- https://example.com
tinydock capture --data tcp port 8080 -- curl -s localhost:8080/orders
tinydock capture -w traffic.pcap -- npm test       # for Wireshark, or tcpdump -r
tinydock --detach --capture all.pcap               # from the first packet at the start
tinydock capture --container web tcp               # of one container, also to other containers
```

```
15:44:10.946  udp    VM:47796 > 192.168.0.27:53  52 bytes  asks for example.com A
15:44:10.959  tcp    VM:55144 > example.com:443 (104.20.23.154)  SYN
15:44:11.016  tcp    VM:55144 > example.com:443 (104.20.23.154)  ACK  1460 bytes  TLS for example.com
```

- A published port has its number on your computer: 8080 for `-p 8080:80`.
- Packets between containers of one VM do not leave it. `tinydock net` shows those connections.
- What TLS encrypts stays encrypted.
- With `--data` or `-w`, passwords and keys that are sent unencrypted are in the output.

## A fake internet

With `--network sink`, nothing leaves the machine, but its programs do not notice at once: every name
exists, every connection opens, HTTP and HTTPS get "200 ok", and mail is accepted. tinydock records it all.

```sh
tinydock --detach --no-docker --name lab --network sink
tinydock sink --data -- tinydock exec "sh /root/install.sh"     # what it sends, and to whom
tinydock sink --json                                           # everything so far
tinydock sink --hosts                                          # only who was asked, and how often
tinydock sink --data pay.example.com "*.stripe.com"            # only what was for these
```

```
16:06:28  dns    example.com A
16:06:28  http   GET http://example.com/licence?host=tinydock
    Host: example.com
    X-Kernel: 6.18.71-tinydock
16:06:28  udp    192.0.2.10:5514  24 bytes
    seen host=tinydock uid=0
```

- Use it for programs that you do not trust, and to test your own without sending real mail or payments.
- Encrypted requests are readable, because the machine and new containers trust the certificates of the sink.
  A program with its own list of certificates, such as Java, hangs up instead, and you see that.
- `docker pull` on your computer still works, also with `--network none`, because tinydock pulls there. `docker pull`
  through `tinydock exec` does not, as it runs in the machine. `apk add` in the machine and `RUN`
  in a Dockerfile get the fake internet. So install what you need first, on a `--disk` that you then start with
  `--network sink`, or in an image.
- `tinydock network sink` turns it on in a machine that runs, and `tinydock network --clear` off again. Containers
  from before do not trust its certificates: create them again.
- All of this works for a cluster too, with one list for all its machines. A Kubernetes pod does not get the
  certificates by itself: mount `/etc/ssl/certs/ca-certificates.crt` as a `hostPath`. The same goes for services
  of `docker service` and `docker stack`, as a bind mount.
- A program that expects a certain answer stops at "ok". Give it one, see below. Other protocols are recorded without an answer.

### Decide how it answers

`--mock FILE` is the same fake internet with answers of your own. The program keeps the real addresses, also
with https, and needs no change:

```json
{
  "GET https://api.example.com/users/*": { "json": [{ "id": 1 }] },
  "POST https://pay.example.com/charge": [{ "status": 503 }, { "status": 201, "json": { "paid": true } }],
  "https://slow.example.com": { "delay": "5s", "text": "at last" },
  "down.example.com": { "fail": "reset" },
  "*": { "status": 404 }
}
```

```sh
tinydock --detach --mock mock.json
tinydock sink --data -- npm test     # what your program really sent, and what it got
tinydock mock other.json             # other answers from now on, in any machine. tinydock mock --help has all fields
```

- The first address that fits is used. A list gives its answers in turn, here to see if a program tries again.
- A payment service often promises the same answer for the same key: `{ "status": 201, "same": "Idempotency-Key" }`.
  With `"match": "order-7"`, an answer is only for requests with this text in them. So one file holds many cases.
- `tinydock sink` says when a program hung up before an answer, and after how long. The first request of a program is
  slow here. If it gives up after a few seconds, send one request before the test.
- `tinydock reset` also starts these lists again, so each test sees the same.
- For the real internet beside your answers, add another `--network`: `tinydock --mock mock.json --network public`.
  Then only the hosts in the file end here. Nothing that is sent to them leaves, also not to a path without an
  answer, which gets 404. A program that has looked up a host before `tinydock mock` names it can still have
  its real address: start the program again.
- Write such a file from real answers with `tinydock record mock.json -- npm test`. It does not keep what your
  program sends, and takes keys, cookies and tokens out of addresses and answers. It cannot find all, and
  leaves names and mail addresses: read the file before you share it.
- `npm test` here means a program that talks to containers in the VM. What runs on your own computer has the
  real internet.

## Change how the kernel starts

```sh
tinydock --no-docker --kernel-args "mem=256M" -- tinydock exec "free -m"
tinydock --no-docker --boot-log --kernel-args "root=/dev/sda1"
```

`--kernel-args` adds settings after those of tinydock, and the last one counts. `--boot-log` shows
every message of the kernel from its first line on. It comes over a serial port, so it also shows why
a kernel stops before it has a console, a disk or a network. With either option, tinydock ends
with the reason and exit code 1 if the kernel gives up. Later messages: `tinydock exec dmesg`. The kernel is Linux 6.18, without
loadable modules and ftrace. `tinydock exec "zcat /proc/config.gz"` lists what it has. It has no
XFS, Btrfs, NFS, RAID, IPsec, SELinux, AppArmor or `bpftrace`.

## Disks to break and repair

```sh
tinydock exec 'truncate -s 400M /root/d.img; mkfs.ext4 -q -N 3000 /root/d.img; mkdir -p /data; mount -o loop /root/d.img /data'
tinydock exec 'df -h /data; df -i /data'      # room and inodes. Either can run out
```

A file can be a disk, with ext4, VFAT, ISO 9660 or SquashFS. With `apk add device-mapper lvm2 cryptsetup losetup`, LVM and LUKS
work, and `dmsetup` makes a disk that reports faults (`flakey`) or is slow (`delay`).

## Try out firewall rules and a bad network

```sh
tinydock exec 'iptables -A INPUT -p tcp --dport 81 -m limit --limit 5/min -j LOG --log-prefix "dropped: "'
tinydock exec 'dmesg | grep "dropped: "'                          # what the rule has seen
tinydock exec "tc qdisc add dev docker0 root netem delay 200ms loss 5%"   # a slow, lossy way to the containers
tinydock slow web --network 200ms --loss 5% --rate 1mbit                 # the same for what one container sends
tinydock slow db --disk 100ms                                            # each fsync of its programs takes so long
tinydock slow db --disk fail                                             # or fails: does the server notice?
tinydock slow db --off                                                   # all is normal again
tinydock --kernel-args psi=1 -- tinydock exec "cat /proc/pressure/cpu"    # what the machine is short of
```

For two machines with a bad line or a firewall between them, see [links](link.md).

`iptables` and `nft` know limits per address (`connlimit`, `hashlimit`, `recent`) and rules for a user or a cgroup
(`owner`, `cgroup`). Before a rule that closes `INPUT`,
run `iptables -I INPUT -s 10.0.2.2 -j ACCEPT`: tinydock comes from this address, and `tinydock exec` and Docker's API
need it.

If you lock yourself out, also by taking away the address or the route of the VM, `tinydock exec` still gets in: after
about 4 seconds without an answer, it takes the VM's console, which needs no network. So you can repair what you broke:

```sh
tinydock exec "ip link set eth0 up; ip addr replace 10.0.2.15/24 dev eth0; ip route replace default via 10.0.2.2"
```

That is for single commands: there is no shell or terminal, the output comes at the end (up to 8 MiB), and input has to
end (up to 256 KiB). A command never runs twice. The one that closed the way has run, but what it said may be lost, with
exit code 125. In VM 2 of a cluster, the address ends in 16. `tinydock reset` works in any case.

A script that wants to know whether the network lets it in can say `tinydock exec --no-console COMMAND`: then the command
does not run, and the exit code is 125.

Published ports of containers do not pass `INPUT`: put rules for them into `DOCKER-USER`.

For visitors with other addresses, make a small internet in the VM: a network namespace, with a cable to it.

```sh
tinydock exec sh <<'END'
ip netns add outside
ip link add outside type veth peer name eth0 netns outside
ip addr add 198.51.100.1/24 dev outside; ip addr add 2001:db8::1/64 dev outside nodad; ip link set outside up
ip -n outside link set eth0 up
ip -n outside addr add 198.51.100.2/24 dev eth0; ip -n outside route add default via 198.51.100.1
# a visitor with any address, and the way back to it
ip -n outside addr add 203.0.113.9/32 dev eth0; ip route add 203.0.113.0/24 via 198.51.100.2
ip -n outside addr add 2001:db8::9/64 dev eth0 nodad
END
tinydock exec 'ip netns exec outside nc -z -w 2 -s 203.0.113.9 198.51.100.1 8080 && echo open || echo closed'
tinydock exec 'ip netns exec outside nc -z -w 2 -s 2001:db8::9 2001:db8::1 22 && echo open || echo closed'
```

The firewall sees the visitor's own address, also at published ports of containers (IPv4). `tinydock exec ip netns del outside` removes it all.

Docker writes its own firewall rules when it starts. If a test deleted them (`iptables -t nat -F`), or Docker must read
a changed `/etc/docker/daemon.json`, restart it. The VM has no service manager, so do it by hand, in about 5 s:

```sh
tinydock exec sh <<'END'
p=$(pidof dockerd); xargs -0 -n1 < /proc/$p/cmdline > /tmp/dockerd.args
kill $p; while [ -d /proc/$p ]; do sleep 0.1; done
xargs setsid < /tmp/dockerd.args >> /var/log/docker.log 2>&1 &
until docker info >/dev/null 2>&1; do sleep 0.2; done
END
```

As on a server, all containers stop, and those with a restart policy such as `--restart always` start again.

Few settings differ from a Linux as it comes: `vm.max_map_count` is 1048576, as many servers with Docker have it, and
processes can open 524288 files. There is no swap. For a test with swap, start with `--disk` and
make a swap file in `/mnt/data`.

## Services with systemd

A container can run systemd with all its units, timers and the journal:

```sh
cat > Dockerfile <<'END'
FROM debian:12
RUN apt-get update && apt-get install -y systemd
STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
END
docker build -t debian-systemd .
docker run -d --name server --privileged --tmpfs /run debian-systemd
until docker exec server test -S /run/systemd/private; do sleep 1; done    # after each start, before systemctl
docker exec server systemctl is-system-running --wait
docker exec server systemctl --failed
docker restart server                                    # its services start in their order, as after a reboot
```

- `docker cp my.service server:/etc/systemd/system/` brings a unit into it. `systemd-analyze verify` in the container finds circles in the order.
- It shares the kernel and the clock with the machine. `tinydock clock TIME` changes both.

## Several machines: find what hangs in a swarm

```sh
tinydock cluster --detach --name shop --nodes 2          # two machines, one Docker. shop/1 is the manager
eval "$(tinydock env --vm shop)"
docker stack deploy -c stack.yml shop                    # docker compose and docker run work too
docker network inspect ingress shop_backend              # which addresses belong to which network
docker pause CONTAINER                                   # a service that takes connections and never answers
tinydock capture --container CONTAINER -c 20 tcp         # its packets, whichever machine it is on
tinydock checkpoint --vm shop                            # and tinydock reset, for all machines together
```

- The last but one shows the packets of one container, also those between containers. `docker ps --format '{{.Names}} {{.ID}}'` lists those of
  all, and `docker service ps NAME` says where each one is.
- A service with a published port is in two networks, `ingress` and its own. A program that passes on its own
  address must take the one that the others can reach. The name of the service always works.
- `docker service ls` says 1/1 as soon as a container runs. The program in it can need many seconds more:
  `tinydock wait` waits for it.
- `tinydock why CONTAINER` follows a request that hangs to the container that has it, also on another machine and behind the address of a service.
- Services take images from a registry, not from the machine where you built them. Without a registry, bring yours to
  the others: `docker save shop:1 | tinydock exec --vm shop/2 docker load`. Swarm also asks the registry in the name for it at
  each start, and an image without one is asked for at Docker Hub.
- A request from outside reaches the network of the container on the published port, and becomes the port of the program
  only there. In `ingress`, all other ports of the container are closed.
- Lose a machine and get it back: `tinydock pause --vm shop/2`, and later `tinydock resume --vm shop/2`. The swarm says
  `Down` after some 15 seconds and starts the containers elsewhere. This works for the manager too, but `DOCKER_HOST` leads to it, so
  ask another one meanwhile: `tinydock exec --vm shop/2 docker ps`.
- `docker pull` through `DOCKER_HOST` pulls on all machines, and `docker images` is one list for all. For one machine alone:
  `tinydock exec --vm shop/2 docker pull IMAGE`.
- Why a service does not get its image, or a machine left the swarm, stands in the log of Docker on that machine:
  `tinydock exec --vm shop/2 tail /var/log/docker.log`.
- Is a published port in use by another program on this computer? `tinydock list` says so.
- Each machine has one slow processor. A health check or an alarm that starts Python every few seconds is a load of its
  own. BusyBox `wget` is lighter.
- With `--network public`, an address in a private network is refused at once. With `--network public,silent`, nobody answers.

For Kubernetes, `tinydock cluster --type k3s` is the same with pods, and `tinydock why` takes the name of a pod or a
deployment. The first start takes minutes, later ones seconds. More in
[docs/kubernetes.md](https://github.com/obegron/tinydock/blob/main/docs/kubernetes.md).

## Examine a program that you do not trust

```sh
tinydock --detach --no-docker --name lab --network sink          # a fake internet, see above
tinydock exec "cat > /root/install.sh; touch /tmp/before" < install.sh
tinydock checkpoint
tinydock sink --data -- tinydock exec "sh /root/install.sh"      # what it sends, and to whom
tinydock exec "find / \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -newer /tmp/before -print"
tinydock reset                                                   # and once more, step by step:
tinydock exec "strace -f -e trace=execve,connect sh /root/install.sh"
```

- If it needs the real internet for its work, use `--network public` or `--network example.com`, and
  `tinydock net` or `tinydock capture` in the place of `tinydock sink`.
- `find` lists the files that are new or have changed. `/.td` and `/.fscmd` belong to tinydock.
  Do not use `find -xdev`: with `--disk`, folders such as `/etc` and `/opt` are mounts of their own.
- A program can notice `strace`, `gdb` or `tcpdump` in the VM and behave itself meanwhile. It cannot
  notice `tinydock capture`. So run it once with nothing else in the VM, and compare:
  `tinydock capture --data -w run1.pcap -- tinydock exec "sh /root/install.sh"`.
- cron does not run until you start it with `crond`. For a job that comes later, [move the clock](#move-the-clock).
- `docker compose` works in the machine too, also if your computer has no Docker at all: `tinydock share .`, and then
  `tinydock exec "docker compose up -d"` in the same folder. Its first use downloads Compose once (34 MB).
- `docker build` downloads its base image inside the machine, which is slow. `docker pull` the image in `FROM` first: that
  uses your computer.
- To run the same test many times, keep one container and use `docker exec`. `docker run` and `docker compose run` take
  seconds each time.
- A published port on your computer belongs to its container, and closes when that stops. To replace a server without a
  gap, keep a proxy with the port in front of it.
- Two machines cannot reach each other, and a server on your computer's `127.0.0.1` is closed to them. For several that
  talk to each other, use `tinydock cluster`: its machines are 10.0.2.15, 10.0.2.16 and so on.
- With `--network public`, names are looked up by the DNS server of your computer. `--dns 1.1.1.1` uses another one.

## Share a folder later

`tinydock share .` shows a folder of your computer to a machine that runs, at `/mnt/host`. `docker run -v` and Compose
then find it under the same path as on your computer. `tinydock share --off` takes it away.

A file that the VM has just read and you then change on your computer can show its old text in the VM for up to a second.
So after an edit, wait a second before you run what depends on it, or copy the file with `tinydock exec` instead.

## Move the clock

```sh
tinydock checkpoint
tinydock clock "2026-12-31 23:59:50"      # UTC. Watch what happens at midnight
tinydock reset && tinydock clock +90d     # the clock stays where you set it, also after a reset
tinydock reset --clock                    # the clock goes back to the time of the checkpoint
tinydock clock now
```

For certificates and tokens that end, jobs that run at night, and dates around the turn of the year. All containers, and
all machines of a cluster, have this time. Programs that wait for 10 minutes still do: only the date moves. A program on
your computer has the real date, so check certificates from inside: `tinydock exec`, or a container. HTTPS to real servers fails with a wrong date, but works with the [fake internet](#a-fake-internet).
The years 2001 to 2099 work, so you can also try 2038-01-19 03:14:07 UTC, the last second that fits into 32 bits.
Without `--disk`, files outside of containers still get the real date.
`crond` looks once a minute, and skips jobs at a jump. So set a time a minute or two before the job.

## Stop the time

```sh
tinydock pause       # every program, and the clock of the VM
tinydock resume
```

Nothing in the VM notices, so no timeout or health check runs out while you think. `docker`
answers with an error meanwhile. To look around while only one container stands still, use
`docker pause web`, and then `tinydock inspect`, or its files:

```sh
pid=$(docker inspect -f '{{.State.Pid}}' web)
tinydock exec "ls -l /proc/$pid/root/tmp; cat /proc/$pid/status"
```

## Rules for a safe sandbox

- `--network none`, `sink`, `public` or a list of sites limits what the VM and its containers reach.
  Without it, they can reach your local network. For an agent, `--network public` is a good start: the
  internet, but not your local network. See [Limit the network](docker.md#limit-the-network).
- Containers see folders of your computer only with `--share`, and can change them. Share a
  copy if that matters.
- The limits are for the VM. An agent that runs on your computer, beside tinydock, has its usual
  rights there.

## Exit codes and output

- `exec` and `-- COMMAND` end with the code of the command. `exec` ends with 255 if the
  connection to the VM is lost.
- 2 is a wrong command line, 1 any other failure.
- Results go to stdout, and messages of tinydock to stderr, each starting with `[tinydock]`.
- Without a terminal there are no colors and no questions.

From a program, `start()` gives you the same VM with `exec`, `checkpoint`, `reset` and `pause`: see
[Node.js](node-api.md).
