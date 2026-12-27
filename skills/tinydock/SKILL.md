---
name: tinydock
description: A whole Linux computer to experiment on, with root, its own kernel and Docker, on any computer with Node.js. Needs no Docker, admin rights or virtualization there. Use it when Docker is missing or not allowed; to run Testcontainers, Compose or Kubernetes; to run, install or examine something risky or unknown; to reproduce a fault on another Linux, with little memory, a full disk, no internet or other kernel settings; to try something destructive again and again from the same state; to test how a program behaves when a web service answers, fails or is slow; to find out what a script changes on a system; to find out why programs hang on each other; or to see from outside what a program does, such as its network packets, files and system calls, also on a fake internet that lets nothing out.
---

# tinydock

`tinydock guide` prints the guide for the installed version. Read it before the first use, and
`tinydock --help` for the options. If the command is missing, `npx tinydock` runs it without
installing (Node.js 22.15 or newer; the first start downloads about 62 MB).

You get a complete computer, not a container: root, its own kernel, network, disk and clock.
Docker is one program on it, and `--no-docker` leaves it out.

```sh
eval "$(tinydock --detach --name lab --network public)"  # ready in about 15 s, sets DOCKER_HOST
tinydock exec "uname -a"            # any command, as root on the machine
tinydock checkpoint                 # then try anything. tinydock reset goes back in 0.2 s. Several: checkpoint NAME
tinydock wait web 5432              # until servers really answer, which can be long after "running"
tinydock why web                    # why it hangs: on whom it waits, through other containers too
tinydock trace web --errors -- curl -s localhost:8080    # why it fails: files, connections
tinydock capture port 443 -- docker exec web ./sync      # its packets, taken outside the machine
tinydock stop lab
```

- `--network sink` is a fake internet: `tinydock sink --data` shows what a program sends, and nothing leaves.
- `tinydock diff` lists what has changed since `tinydock checkpoint`. `tinydock mock FILE` decides how web
  addresses answer, `tinydock record FILE` writes such a file from real ones, and `tinydock network` sets what can be reached.
- It is an emulator: work that computes a lot is many times slower than on the computer itself. Where
  a normal Docker is at hand and the task is ordinary, that is faster.
- It is Alpine Linux with a start of its own: no systemd, and `/etc/fstab` and `reboot` do nothing. The guide shows systemd in a
  container. To see how another distribution boots, use a full VM.
- `tinydock cluster --nodes 2` is a Docker swarm of two machines, and with `--type k3s` it is Kubernetes for `kubectl`.
- In a new shell, `eval "$(tinydock env lab)"` sets `DOCKER_HOST` again.
- The machine sees folders of this computer only with `--share DIR`.
