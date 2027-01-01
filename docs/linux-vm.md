# A Linux machine without admin rights

tinydock is a complete Linux computer in a Node.js process. It needs no virtualization, WSL,
admin rights or installer, so it also runs on a locked-down PC, a virtual desktop or in CI.

```sh
tinydock --shell --no-docker --share .
```

You are root in Alpine Linux after about 3 seconds, in the folder you started from. `exit`
stops the machine. Leave out `--no-docker` to have Docker in it as well.

- `apk add git python3 gcc` installs programs.
- `--disk FILE` keeps the whole system between starts: installed programs, settings and your
  files. Without it, everything is new at each start. Together with Docker, the disk keeps
  Docker's data and `/mnt/data`, and the system itself is new each time.
- `--name work` gives it a name, if you run several.
- It is an emulator with one x86-64 core. Shell tools feel normal. Compiling a large program
  does not.

## Several shells, and commands from outside

While it runs, from any other terminal:

```sh
tinydock list                     # what runs now
tinydock exec                     # another shell in it
tinydock exec uname -a            # one command
tinydock exec "ps aux | head"     # one argument with spaces is a line for the shell
tinydock exec --vm work make      # in the VM with that name
```

`exec` starts in the same folder if it is in the share, passes input, output and the exit code
on, and takes about 0.1 s. A script can use it like `ssh`:

```sh
cat data.csv | tinydock exec "sort | uniq -c" > counts.txt
```

If you prefer the browser, `--web` and `--app` give you [a terminal there](dashboard.md).

## Share a folder

`--share DIR` shows a folder of your computer at `/mnt/host`. It is live and read-write in both
directions.
Hard links and named pipes do not work in it: programs like Git copy instead.

The guest side is a FUSE filesystem (`tdio share`). Each file operation is one
request over the `.fscmd` channel, and the launcher performs it inside the share
directory; paths can't escape it, and the directory itself can't be replaced. On a Mac and on
Windows, don't give the same folder to two VMs that run programs you don't trust: together they
could swap a folder for a link at the right moment. Files created from the guest belong to the
user running tinydock, and are never set-user-ID. Attribute caching is 1 second, so host-side changes show
up almost immediately. Large-file throughput is a few MB/s, limited by the guest CPU.

## Compress with the speed of your computer

`tdio gzip` and `tdio gunzip` work in the VM, but compress on your computer. They read stdin and write stdout. For example, with a
PostgreSQL container named `pg` and a host share mounted at `/mnt/host`:

```sh
set -eo pipefail
docker exec pg pg_dump -U test test | tdio gzip > /mnt/host/test.sql.gz.tmp
mv /mnt/host/test.sql.gz.tmp /mnt/host/test.sql.gz
```

To import into an existing empty database named `restored`:

```sh
set -eo pipefail
tdio gunzip < /mnt/host/test.sql.gz |
  docker exec -i pg psql -X -v ON_ERROR_STOP=1 -U test restored
```

The filter uses Node's native zlib over the existing 9p channel. It also
works without a host share. The launcher receives bytes only. No library
injection, guest kernel changes or elevated host privileges are required.
Programs inside containers keep their normal compression behavior.

Each VM supports eight concurrent filters. They send up to 512 KiB per
request, and send what they have after a 1 s pause in the input. A stream
expires after two minutes without a request. A filter waiting on a silent
producer sends an empty request every 30 s, so slow pipelines such as
`docker logs -f` keep working. Finish all streams
before saving a snapshot. A corrupt or incomplete stream can produce partial
output before the command fails, so check the pipeline status and use a
temporary file for backups.
