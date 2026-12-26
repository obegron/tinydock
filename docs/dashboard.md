# The dashboard and terminal in the browser

`tinydock --web` prints a private address for your browser, and `tinydock --app` opens it in
a window of its own, without an address bar. Both show the VM's terminal and a Docker dashboard.
On Windows, `--app` looks for Microsoft Edge first and then Google Chrome, and elsewhere for
the Chromium-based browsers that are installed. `TINYDOCK_BROWSER` is the path of another one.

[`tinydock ui`](ui.md) opens the same dashboard for any machine that runs, also without `--web`.

**Terminal** connects to the Alpine shell. It supports ANSI 24-bit color,
Unicode emoji, window resizing, and Ctrl+Shift+C / Ctrl+Shift+V for copy
and paste. The page serves xterm.js and the terminal font, JetBrains Mono Nerd
Font, locally, so prompts with Powerline symbols and icons render without
installing anything. Emoji use the system's emoji font; without one they show
as boxes.
To try the colors, run this in the browser terminal.

```sh
printf '\033[38;2;255;99;71mHello 🐳\033[0m\n'
```

**Docker** refreshes every three seconds while visible. Guest CPU and RAM
cover the entire VM. Network totals and rates use the guest's eth0 interface.
Storage shows the persistent filesystem's usage and capacity with `--disk`,
or combined Docker and containerd RAM filesystem usage otherwise.

- Click a forwarded TCP port such as `8888 → 80/tcp` to open the service in
  a new browser tab. Links assume HTTP, or HTTPS for container ports 443
  and 8443. UDP and ports without active forwarding stay plain text.
- Click a container name or **Logs** for the last 500 lines of stdout and
  stderr. New output streams while the container runs. **Pause** holds the
  view while new lines are kept, and **Timestamps** adds Docker's receive
  time to each line.
- **Shell** opens an interactive `/bin/sh` inside a running container.
  The image must include that shell. Use `exit` to finish the session.
- **Stop** and **Restart** act on a running container. Docker waits up to
  10 s for it to exit before killing it. A stopped container offers
  **Start** and **Remove**. Remove asks for confirmation, keeps named
  volumes, and never forces a running container. The row shows Stopping…
  while Docker works. One container action and one image action can run at
  the same time, so a long pull doesn't block stopping a container. A red
  status dot marks a container that exited with a nonzero code.

Under **Docker → Images**, each row represents a local image tag or an
untagged image. Click the name for details: ID, digest, platform,
entrypoint and command, exposed ports, environment (values of names such as
`*PASSWORD*`, `*TOKEN*` or `*KEY*` are hidden), volumes, labels, layers with
sizes, and the containers that use it. **Pull image** accepts a repository
with an optional tag (default `latest`). **Update** pulls the selected tag
again. Pulls use the launcher's Docker proxy
and don't replace existing containers. The dashboard doesn't send registry
credentials. With fast pull, the page shows three steps: the download on the
host, the copy into the VM and the extraction there. Each has a bar in bytes
and an estimate of the time left. Open **Layers** to follow every layer.
`docker pull` in a terminal shows the same steps per layer. The page also
follows pulls made by other clients, such as `docker run` or Testcontainers.
Ctrl-C cancels a pull; an import that has begun in the VM still completes.

**Run** starts a new container in the background. For example, choose
`nginx:latest`, enter `8888:80` for published ports, and leave the command
blank for the image default. You can enter several mappings separated by
commas, such as `8888:80, 5353:53/udp`. The dialog suggests ports from the
image's exposed ports. Enter environment variables one `NAME=value` per line.
PostgreSQL, for example, needs `POSTGRES_PASSWORD` (or
`POSTGRES_HOST_AUTH_METHOD=trust` for a throwaway database). The optional
command accepts quoted arguments, such as `sh -c 'echo hello; sleep 60'`, but
expands no variables. **Privileged** gives the container full access to the
VM, including any `--share` folder. Db2 and Docker-in-Docker need it. To grant
less, add or drop single capabilities, such as `IPC_LOCK`, under **Advanced**.
If the container cannot start, the dialog stays open with the error and the
unused container is removed. On success the page switches
to **Containers** and highlights the new container. **Remove** asks for confirmation, then removes only the
selected tag or untagged image without forcing deletion.

**Duplicate** on a container opens the same form filled with its ports,
environment variables, command and capabilities, so you can change some and
start a new container. The original is not changed. Host ports that are in
use move to the next free port. Networks, restart policy, limits and
named volumes are copied too. Both containers then use the same named volumes,
so stop the original before starting a second database on its data. Files
written inside the original container are not copied. The form shows
environment values, including passwords, in plain text.

If a container exits right after starting, the page says so and offers its
logs. Press Ctrl+F6 to move the keyboard focus out of a terminal.

The Terminal tab keeps the VM shell separate. Switching to it or Docker
keeps the current container tab open. Click **×** on that tab to disconnect
without stopping the container. Opening another container or switching
between Logs and Shell replaces the current container session. If that
session is an open shell, the page asks first.
With `--no-docker`, the page shows only the Terminal tab: `--web
--no-docker` (or `--app --no-docker`) gives a browser shell on a plain Alpine
VM that boots in about 3.5 seconds, and `--share DIR` works there too.

Keep the URL private. It grants access to the guest root shell, including
any directory mounted with `--share`. The browser listener uses a random port
on 127.0.0.1 and a new token per launch. The Docker API still has its own
`--bind` and `--port` settings.

One window or tab controls the console at a time. If another tab takes over,
the page offers **Use this tab**. After a lost connection it offers
**Reconnect**, which replays recent output. Closing the page leaves the VM
running. In the browser, `exit` starts a new shell and Ctrl+] is ordinary
input. Use the power button (it asks first) or Ctrl+C in the launcher to stop
the VM. Use `--disk` to persist Docker data.
Everything else works with `npm install --omit=optional`, which leaves the page's parts out.
