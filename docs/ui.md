# One page for all your machines

```sh
tinydock ui
```

opens a page with every VM, cluster and snapshot of yours, also those that you started with a
command. It does not need a running VM.

- **New machine** starts one with Docker, plain Linux, a Docker cluster or Kubernetes. The
  defaults work without filling in anything.
- **Open** shows its dashboard in a new window: the containers, and a shell in the machine. See
  [the dashboard](dashboard.md). It works for every machine, also without `--web`.
- **Checkpoint** remembers a machine as it is now, and **Go back** returns to that. **Pause** stops
  it with its clock. These three work for single machines, not for clusters.
- **Start a copy** makes a new machine from a [snapshot](snapshots.md) in about a second. If the ports
  of its containers are in use, they open on 127.0.0.2 or a following address (not on macOS).

Your machines are not part of the page. Closing it, or ending `tinydock ui` with Ctrl-C, stops none
of them, also not one that is still starting. Stop them on the page or with `tinydock stop`.

## What stays when a machine stops

A machine keeps its data in memory, unless you choose **Keep its data when it stops**. The page
says which it is, and asks before something is lost. With that choice, the data is on a disk image
in `~/.tinydock/disks`: the whole system of a plain Linux machine, or Docker's containers, images and
volumes. The machine stays in the list when it is stopped, and **Start** starts it
again with the same settings. The same holds for machines that a command started with `--disk`.

**Remove from list** does not delete the disk image. Delete the file yourself if you do not need it.

## Who can use the page

The page is only on this computer, and its address has a secret key in it. Whoever has the address
can start machines, share folders with them and use a shell in them, so keep it private. The
address stays the same, and you can bookmark it. `tinydock ui --new-address` makes a new one.

`--port` is another port than 23750. `--no-open` only prints the address.
