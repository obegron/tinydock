# A sandbox that an agent can use

Most sandboxes hold an agent in. tinydock gives it a machine: a real Linux computer with
Docker where it is root, can install, break and watch anything, and go back in a fraction of
a second. Nothing on your computer changes, except in a folder that you share.

The same tools help people who want to know what a container is doing.

`tinydock guide` prints this page.

## Start

```sh
eval "$(tinydock --detach --name lab --network public)"   # ready after about 15 seconds
docker compose up -d                                      # DOCKER_HOST is set
tinydock stop lab                                         # at the end
```

`--detach` returns when the VM is ready, and prints the line that sets `DOCKER_HOST`. If port 2375 is
in use, add `--port`. With several VMs, each command takes `--vm NAME`. Without it, a command is for
the VM that `DOCKER_HOST` names, or for the only one. It never guesses.

For one command, this does everything and exits with its result:

```sh
tinydock -- npm test
```

It is an emulator. Starting containers takes seconds, and programs that compute a lot take many
times longer than usual. Allow for that in timeouts. `tinydock inspect` tells slow from stuck.

## Try, and go back

```sh
tinydock checkpoint          # 0.4 s: containers, volumes, memory, running programs
docker exec db psql -U postgres -c 'drop table users'
tinydock reset               # 0.2 s: everything is as it was, as often as you like
```

There is one checkpoint at a time, in the memory of tinydock. For states to keep, or several at
once, see [snapshots](snapshots.md).

## Look inside

| To know | Use |
|---|---|
| What runs, what is busy, what looks wrong | `tinydock inspect`, `--json` for all processes |
| Why a program hangs or fails | `tinydock trace web --seconds 5`, `--json` for one object per line |
| Only what failed: missing files, refused connections | `tinydock trace web --errors --seconds 5` |
| Where its time goes | `tinydock trace web --count --seconds 5` |
| Whom it contacts, and what was refused | `tinydock net web --seconds 10`, `--json` for one object per line |
| Anything else, as root in the VM | `tinydock exec "dmesg \| tail"` |

The containers need no preparation and no tools of their own, so this works with images that
have no shell. `inspect` ends with what looks wrong:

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

`net` shows each connection with the name that was looked up:

```
08:49:28  app               open       db:5432
08:49:28  app               open       example.com:80 (172.66.147.243)
08:49:28  DNS               no name    example.org
08:49:28  app               refused    1.1.1.1:80
```

A program that already waits when `trace` starts is in its first lines, with what it waits for
in the kernel: `do_epoll_wait` waits for a connection or data, `futex` for another thread, and
`hrtimer_nanosleep` sleeps.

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

- `--network none`, `public` or a list of sites limits what the VM and its containers reach.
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
