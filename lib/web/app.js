const $ = id => document.getElementById(id);
const protocol = 4;
const settings = {
  allowProposedApi: true,
  cursorBlink: true, cursorStyle: "bar", cursorWidth: 2,
  fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", "Segoe UI Emoji", "Noto Color Emoji", monospace',
  fontSize: 16, lineHeight: 1.15, scrollback: 10000,
  theme: {
    background: "#101114", foreground: "#e5e5e5", cursor: "#ffffff",
    selectionBackground: "#47566d", red: "#e74856", green: "#16c60c",
    yellow: "#f9f1a5", blue: "#609cff", magenta: "#b4009e", cyan: "#61d6d6",
  },
};
function createTerminal(element, options = {}) {
  const terminal = new Terminal({ ...settings, ...options });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  terminal.open(element);
  terminal.attachCustomKeyEventHandler(shortcut);
  const observer = new ResizeObserver(() => {
    if (element.clientWidth) fit.fit();
  });
  observer.observe(element);
  terminal.onResize(() => {
    if (element.clientWidth) $("size").textContent = `${terminal.cols} × ${terminal.rows}`;
  });
  return { terminal, fit, observer };
}

const main = createTerminal($("terminal"));
const { terminal, fit } = main;
let session;
function connect(path) {
  const ws = new WebSocket(`ws://${location.host}/${path}`, location.hash.slice(1) || "missing");
  ws.binaryType = "arraybuffer";
  return ws;
}
const socket = connect("console");
function bindInput(term, ws) {
  function write(data) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
  term.onData(text => write(new TextEncoder().encode(text)));
  term.onBinary(text => write(Uint8Array.from(text, c => c.charCodeAt(0))));
  const resize = () => write(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  term.onResize(resize);
  resize();
}

function refresh() {
  if (socket.readyState !== WebSocket.OPEN || $("refresh").disabled) return;
  const list = !$("dashboard").hidden;
  $("refresh").disabled = list;
  socket.send(JSON.stringify({ type: "status", protocol, list, images: !$("images").hidden }));
}
function active() {
  return $("detail").hidden ? main : session;
}
function view(tab) {
  for (const id of ["shell", "docker", "session"]) $(id).setAttribute("aria-pressed", id === tab);
  $("dashboard").hidden = tab !== "docker";
  $("terminal").hidden = tab !== "shell";
  $("detail").hidden = tab !== "session";
  $("actions").hidden = $("size").hidden = tab === "docker";
  if (tab === "docker") return refresh();
  const { terminal, fit } = active();
  fit.fit();
  $("size").textContent = `${terminal.cols} × ${terminal.rows}`;
  $("paste").disabled = terminal.options.disableStdin;
  terminal.focus();
}
$("shell").onclick = () => view("shell");
$("back").onclick = $("docker").onclick = () => view("docker");
$("session").onclick = () => view("session");
function disposeSession() {
  if (!session) return;
  session.ws.close();
  session.observer.disconnect();
  session.terminal.dispose();
  session = null;
  $("sessionTab").hidden = true;
}
$("closeTab").onclick = $("close").onclick = () => {
  if (!$("detail").hidden) view("docker");
  disposeSession();
  if ($("terminal").hidden) $("docker").focus();
  else terminal.focus();
};

function openContainer(container, mode) {
  if (session?.id === container.id && session.mode === mode && session.ws.readyState < 2) return view("session");
  disposeSession();
  const logs = mode === "logs";
  $("sessionTab").hidden = $("detail").hidden = false;
  $("terminal").hidden = $("dashboard").hidden = true;
  $("closeTab").setAttribute("aria-label", `Close ${container.name} tab`);
  $("sessionName").textContent = $("containerName").textContent = container.name;
  $("logs").setAttribute("aria-pressed", logs);
  $("exec").setAttribute("aria-pressed", !logs);
  $("exec").disabled = container.state !== "running";
  $("logs").onclick = () => openContainer(container, "logs");
  $("exec").onclick = () => openContainer(container, "shell");
  const ws = connect(`${mode}/${container.id}`);
  session = { ...createTerminal($("output"), { convertEol: logs, disableStdin: true }), ws, id: container.id, mode };
  view("session");
  const term = session.terminal;
  ws.onmessage = ({ data }) => {
    if (session?.ws !== ws) return;
    if (data === "ready" && !logs) {
      term.options.disableStdin = false;
      bindInput(term, ws);
      if (!$("detail").hidden) {
        $("paste").disabled = false;
        term.focus();
      }
    } else if (typeof data !== "string") term.write(new Uint8Array(data));
  };
  ws.onclose = event => {
    if (session?.ws !== ws) return;
    term.options.disableStdin = true;
    if (!$("detail").hidden) $("paste").disabled = true;
    term.writeln(`\r\n\x1b[2m[${event.reason || "Disconnected"} · Click ${logs ? "Logs" : "Shell"} to reopen]\x1b[0m`);
  };
}
$("refresh").onclick = refresh;
$("full").onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
$("clear").onclick = () => { active().terminal.clear(); active().terminal.focus(); };
$("copy").onclick = async () => {
  const { terminal } = active();
  try {
    if (terminal.hasSelection()) await navigator.clipboard.writeText(terminal.getSelection());
  } catch { alert("Clipboard access denied. Use the browser’s Copy command."); }
  terminal.focus();
};
$("paste").onclick = async () => {
  const { terminal } = active();
  try { terminal.paste(await navigator.clipboard.readText()); }
  catch { alert("Clipboard access denied. Try Ctrl+V in the terminal."); }
  terminal.focus();
};
function shortcut(event) {
  if (!event.ctrlKey || !event.shiftKey || !["KeyC", "KeyV"].includes(event.code)) return true;
  event.preventDefault();
  if (event.type === "keydown") $(event.code === "KeyC" ? "copy" : "paste").click();
  return false;
}

function bytes(n) {
  if (!Number.isFinite(n)) return "—";
  const i = Math.max(0, Math.min(4, Math.floor(Math.log2(n || 1) / 10)));
  return (n / 1024 ** i).toFixed(i && n < 10 * 1024 ** i ? 1 : 0) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}
function usage(u) {
  const group = document.querySelector(".usage");
  const readings = { cpu: u?.cpu, ram: u?.memory, network: u?.rx, used: u?.storage };
  for (const [id, value] of Object.entries(readings)) {
    $(id).parentElement.hidden = !Number.isFinite(value);
  }
  group.hidden = !Object.values(readings).some(Number.isFinite);
  if (group.hidden) return;
  if (Number.isFinite(u.cpu)) {
    $("cpu").textContent = u.cpu.toFixed(1) + "%";
    $("load").value = u.cpu;
  }
  $("ram").textContent = bytes(u.memory);
  $("ramLoad").value = 100 * u.memory / u.memoryTotal;
  const totals = `↓ ${bytes(u.rx)}  ↑ ${bytes(u.tx)} total`;
  const rates = Number.isFinite(u.rxRate) && Number.isFinite(u.txRate);
  $("network").textContent = rates ? `↓ ${bytes(u.rxRate)}/s  ↑ ${bytes(u.txRate)}/s` : totals;
  $("totals").textContent = rates ? totals : "";
  $("used").textContent = bytes(u.storage);
  $("capacity").textContent = u.capacity ? `of ${bytes(u.capacity)} on disk` : "In RAM · Docker + containerd";
}
function containerRow(c) {
  const row = document.createElement("tr");
  if (c.state === "running") row.className = "running";
  function button(parent, label, mode) {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = mode === "logs" ? `View logs for ${c.name}` : `Open /bin/sh in ${c.name}`;
    b.onclick = () => openContainer(c, mode);
    parent.append(b);
  }
  const name = row.insertCell();
  if (c.id) button(name, c.name, "logs");
  else name.textContent = c.name;
  row.insertCell().textContent = c.image;
  row.insertCell().textContent = c.status || c.state;
  const ports = row.insertCell();
  if (!c.ports.length) ports.textContent = "—";
  for (const port of c.ports) {
    const { href, label } = typeof port === "string" ? { label: port } : port;
    const link = document.createElement(href ? "a" : "span");
    link.textContent = label;
    if (href) {
      link.href = link.title = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    ports.append(link);
  }
  const controls = document.createElement("div");
  controls.className = "controls";
  row.insertCell().append(controls);
  const lifecycle = document.createElement("div");
  lifecycle.className = "controls";
  row.insertCell().append(lifecycle);
  if (!c.id) return row;
  button(controls, "Logs", "logs");
  if (c.state === "running") button(controls, "Shell", "shell");
  const actions = c.state === "running" ? [["stop", "Stop"], ["restart", "Restart"]]
    : [["start", "Start"], ["remove", "Remove"]];
  for (const [action, label] of actions) {
    const b = document.createElement("button");
    b.className = action;
    b.dataset.action = action;
    b.textContent = label;
    b.title = `${label} ${c.name}`;
    b.disabled = imageBusy;
    b.onclick = () => containerAction(c, action);
    lifecycle.append(b);
  }
  return row;
}
function containerAction(c, action) {
  if (imageBusy || socket.readyState !== WebSocket.OPEN) return;
  if (action === "remove" && !confirm(`Remove container ${c.name}? Its writable layer is deleted. Named volumes are kept.`)) return;
  socket.send(JSON.stringify({ type: "container", action, id: c.id }));
  setBusy(true);
  feedback(`${{ stop: "Stopping", start: "Starting", restart: "Restarting", remove: "Removing" }[action]} ${c.name}…`);
}

let imageBusy = false;
function resources(images) {
  $("images").hidden = $("pullImage").hidden = !images;
  $("containers").hidden = images;
  $("showContainers").setAttribute("aria-pressed", !images);
  $("showImages").setAttribute("aria-pressed", images);
  $("count").textContent = "";
  refresh();
}
$("showImages").onclick = () => resources(true);
$("showContainers").onclick = () => resources(false);
$("pullImage").onclick = () => imageDialog("pull");
$("cancelImage").onclick = () => $("imageDialog").close();

// Pull progress: a determinate bar while bytes or layers are counted,
// and a moving bar with elapsed time while the VM imports the image,
// which reports no progress of its own.
let ticker, phase, phaseStart;
function feedback(text, error = false, progress) {
  clearInterval(ticker);
  $("feedback").hidden = !text;
  $("feedback").classList.toggle("error", error);
  $("feedbackText").textContent = text;
  const bar = $("pullBar");
  bar.hidden = !progress || progress.phase === "done" || error;
  if (bar.hidden) return;
  if (progress.phase !== phase) [phase, phaseStart] = [progress.phase, Date.now()];
  if (progress.fraction === null) {
    bar.removeAttribute("value");
    const tick = () => { $("feedbackText").textContent = `${text} · ${Math.round((Date.now() - phaseStart) / 1000)} s`; };
    tick();
    ticker = setInterval(tick, 1000);
  } else bar.value = progress.fraction;
}
function setBusy(busy) {
  imageBusy = busy;
  $("pullImage").disabled = busy;
  for (const b of $("imageRows").querySelectorAll("button")) b.disabled = busy;
  for (const b of $("containerRows").querySelectorAll("button[data-action]")) b.disabled = busy;
}
function imageDialog(action, image) {
  const pulling = action === "pull";
  const reference = image?.tag || image?.id || "";
  const form = $("imageForm");
  form.reset();
  $("dialogTitle").textContent = { run: "Run container", remove: "Remove image", pull: "Pull image" }[action];
  $("selectedImage").textContent = pulling ? "" : reference;
  $("pullOptions").hidden = !pulling;
  $("reference").required = pulling;
  $("reference").value = pulling ? reference : "";
  $("runOptions").hidden = action !== "run";
  $("removeNote").hidden = action !== "remove";
  $("submitImage").textContent = { run: "Run", remove: "Remove", pull: "Pull" }[action];
  $("submitImage").classList.toggle("remove", action === "remove");
  form.onsubmit = event => {
    event.preventDefault();
    if (imageBusy || socket.readyState !== WebSocket.OPEN) return;
    const target = pulling ? $("reference").value.trim() : reference;
    socket.send(JSON.stringify({
      type: "image", action, reference: target, id: image?.id,
      name: $("runName").value.trim(), ports: $("runPorts").value.trim(), command: $("runCommand").value.trim(),
    }));
    setBusy(true);
    feedback(`${{ run: "Starting", remove: "Removing", pull: "Pulling" }[action]} ${target}…`);
    $("imageDialog").close();
  };
  $("imageDialog").showModal();
  $(pulling ? "reference" : action === "run" ? "runName" : "cancelImage").focus();
}

function renderImages(state) {
  const images = state.images || [];
  $("count").textContent = images.length ? `${images.length} local` : "";
  $("noImages").hidden = !!images.length;
  $("noImages").textContent = state.imageError ? "Cannot list local images. Retrying…" : "No local images. Pull an image to get started.";
  $("imageRows").replaceChildren(...images.map(image => {
    const row = document.createElement("tr");
    row.insertCell().textContent = image.tag || "Untagged";
    const id = row.insertCell();
    id.title = image.id;
    id.textContent = image.id.replace(/^sha256:/, "").slice(0, 12);
    row.insertCell().textContent = bytes(image.size);
    row.insertCell().textContent = new Date(image.created * 1000).toLocaleDateString();
    const controls = document.createElement("div");
    controls.className = "controls";
    row.insertCell().append(controls);
    for (const [action, label] of [["run", "Run"], ["pull", "Pull again"], ["remove", "Remove"]]) {
      if (!image.tag && action === "pull") continue;
      const button = document.createElement("button");
      button.className = action;
      button.disabled = imageBusy;
      button.textContent = label;
      button.onclick = () => imageDialog(action, image);
      controls.append(button);
    }
    return row;
  }));
}

function render(state) {
  $("showImages").hidden = !(state.protocol >= 3 && state.ready && state.docker);
  if (!$("dashboard").hidden) {
    usage(state.usage);
    const notice = $("notice");
    if (notice) {
      notice.hidden = state.protocol === protocol;
      notice.textContent = state.protocol > protocol ? "Dashboard updated. Reload this window to use the new controls."
        : "Older launcher running. All dashboard features will be available on the next launch.";
    }
  }
  $("state").textContent = state.ready ? "Running" : "Starting";
  $("state").classList.toggle("running", state.ready);
  $("memory").textContent = state.mem + " MiB";
  $("ip").textContent = state.ip || "—";
  $("storage").textContent = state.storage === "tmpfs" ? "RAM" : state.storage || "—";
  $("version").textContent = !state.docker ? "Disabled" : state.version || "Starting…";
  const seconds = Math.floor((Date.now() - state.started) / 1000);
  $("uptime").textContent = `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
  if (state.ready && state.docker && !$("dashboard").hidden) {
    // Switching lists while a refresh is in flight needs a fresh response.
    if (!$("images").hidden) {
      if (state.images || state.imageError) return renderImages(state);
      return refresh();
    }
    if (!state.error && !state.containers) return refresh();
  } else if (state.ready && state.docker) return;
  const rows = state.containers || [];
  const running = rows.filter(c => c.state === "running").length;
  $("count").textContent = state.containers ? `${running} running / ${rows.length} total` : "";
  $("empty").hidden = rows.length > 0;
  $("empty").textContent = !state.docker ? "Docker is disabled for this VM."
    : state.error ? "Could not reach Docker. Retrying…"
    : !state.ready ? "Waiting for Docker Engine…" : "No containers yet.";
  $("containerRows").replaceChildren(...rows.map(containerRow));
}
socket.onopen = () => {
  bindInput(terminal, socket);
  if (!$("terminal").hidden) view("shell");
  refresh();
};
let replay = true;
socket.onmessage = ({ data }) => {
  if (typeof data !== "string") {
    // Redraw the initial scrollback after fitting the terminal to the page.
    terminal.write(new Uint8Array(data), replay ? () => terminal.refresh(0, terminal.rows - 1) : undefined);
    replay = false;
    return;
  }
  const message = JSON.parse(data);
  if (message.type === "image" || message.type === "container") {
    feedback(message.text, message.error, message.done ? undefined : message.progress);
    if (message.done) {
      setBusy(false);
      refresh();
    }
    return;
  }
  $("refresh").disabled = false;
  render(message);
};
const poll = setInterval(() => {
  if (!document.hidden && (!$("dashboard").hidden || !$("state").classList.contains("running"))) refresh();
}, 3000);
socket.onclose = event => {
  clearInterval(poll);
  $("imageDialog").close();
  if (imageBusy) feedback("Disconnected. Check Docker for the action result.", true);
  setBusy(true);
  terminal.options.disableStdin = true;
  $("refresh").disabled = true;
  $("state").className = "";
  $("state").textContent = event.reason || "Disconnected · reopen the launcher URL";
};
