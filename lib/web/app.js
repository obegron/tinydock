const $ = id => document.getElementById(id);
const protocol = 9;
const settings = {
  allowProposedApi: true,
  cursorBlink: true, cursorStyle: "bar", cursorWidth: 2,
  fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", monospace',
  fontSize: 16, lineHeight: 1.15, scrollback: 10000,
  theme: {
    background: "#101114", foreground: "#e5e5e5", cursor: "#ffffff",
    selectionBackground: "#47566d", red: "#e74856", green: "#16c60c",
    yellow: "#f9f1a5", blue: "#609cff", magenta: "#b4009e", cyan: "#61d6d6",
  },
};
// xterm measures the cell size from the font when it opens, so terminals
// switch to the Nerd Font once it has loaded. Emoji fall back to the system.
const nerdFont = `"tinydock Mono", ${settings.fontFamily}`;
const fontReady = Promise.all([400, 700].map(weight => document.fonts.load(`${weight} 16px "tinydock Mono"`)))
  .then(faces => faces.every(list => list.length), () => false);
function createTerminal(element, options = {}) {
  const terminal = new Terminal({ ...settings, ...options });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  terminal.open(element);
  // Logs take no input, so Tab moves on to the next control as usual.
  terminal.attachCustomKeyEventHandler(event => event.key === "Tab" && options.cursorBlink === false ? false : shortcut(event));
  terminal.textarea.setAttribute("aria-description", "Press Control F6 to leave the terminal.");
  const observer = new ResizeObserver(() => {
    if (element.clientWidth) fit.fit();
  });
  observer.observe(element);
  fontReady.then(loaded => {
    if (!loaded) return;
    terminal.options.fontFamily = nerdFont;
    if (element.clientWidth) fit.fit();
  });
  terminal.onResize(() => {
    if (element.clientWidth) $("size").textContent = `${terminal.cols} × ${terminal.rows}`;
  });
  return { terminal, fit, observer };
}

const main = createTerminal($("terminal"));
const { terminal } = main;
let session;
function connect(path) {
  const ws = new WebSocket(`ws://${location.host}/${path}`, location.hash.slice(1) || "missing");
  ws.binaryType = "arraybuffer";
  return ws;
}
const socket = connect("console");
function send(message) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}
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

// ---- small helpers ---------------------------------------------------------
function el(tag, { dataset = {}, ...props } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const [k, v] of Object.entries(dataset)) node.dataset[k] = v;
  node.append(...children.filter(c => c !== null && c !== undefined));
  return node;
}
// The dashboard re-renders every few seconds. Put keyboard focus back on
// the same control afterwards, matched by its accessible name.
function keepFocus(render) {
  const focused = document.activeElement;
  const key = focused?.closest?.("tbody, #vms") && (focused.ariaLabel || focused.textContent);
  render();
  if (!key) return;
  const again = [...document.querySelectorAll("tbody button, tbody a, tbody summary, #vms button")]
    .find(b => (b.ariaLabel || b.textContent) === key);
  again?.focus({ preventScroll: true });
}
function cell(row, label, ...content) {
  const td = row.insertCell();
  td.dataset.label = label;
  td.append(...content);
  return td;
}
// Long references such as mcr.microsoft.com/mssql/server:2019-latest may
// wrap after "/" and ":" instead of widening the table.
function breakable(text) {
  return String(text ?? "").split(/(?<=[/:])/).flatMap((part, i) => i ? [document.createElement("wbr"), part] : [part]);
}
function bytes(n) {
  if (!Number.isFinite(n)) return "—";
  const i = Math.max(0, Math.min(4, Math.floor(Math.log2(n || 1) / 10)));
  return (n / 1024 ** i).toFixed(i && n < 10 * 1024 ** i ? 1 : 0) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}
function ago(seconds) {
  const s = Math.max(0, Date.now() / 1000 - seconds);
  const [n, unit] = s < 3600 ? [s / 60, "minute"] : s < 86400 ? [s / 3600, "hour"] : s < 86400 * 60 ? [s / 86400, "day"]
    : s < 86400 * 730 ? [s / (86400 * 30), "month"] : [s / (86400 * 365), "year"];
  const whole = Math.max(1, Math.floor(n));
  return s < 60 ? "just now" : `${whole} ${unit}${whole === 1 ? "" : "s"} ago`;
}
function duration(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}
function confirmAction(title, text, ok, danger = false) {
  return new Promise(resolve => {
    const dialog = $("confirmDialog");
    $("confirmTitle").textContent = title;
    $("confirmText").textContent = text;
    $("confirmOk").textContent = ok;
    $("confirmOk").className = danger ? "danger" : "primary";
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
    dialog.showModal();
    $("confirmCancel").focus();
  });
}

// ---- views and sessions ----------------------------------------------------
// One status request at a time. The button itself stays enabled, because
// disabling it on every 3 s poll made it flicker.
let statusPending = false;
function refresh() {
  if (socket.readyState !== WebSocket.OPEN || statusPending) return;
  const list = !$("dashboard").hidden;
  statusPending = list;
  send({ type: "status", protocol, list, images: !$("images").hidden });
}
function active() {
  return $("detail").hidden ? main : session;
}
function view(tab) {
  for (const id of ["shell", "docker", "snapshots", "session"]) $(id).setAttribute("aria-selected", id === tab);
  $("dashboard").hidden = tab !== "docker";
  $("snapshotView").hidden = tab !== "snapshots";
  $("terminal").hidden = tab !== "shell";
  $("detail").hidden = tab !== "session";
  $("actions").hidden = $("size").hidden = $("keys").hidden = tab === "docker" || tab === "snapshots";
  if (tab === "snapshots") return loadSnapshots();
  if (tab === "docker") return refresh();
  $("consoleVM").hidden = tab !== "shell" || !(lastState?.nodes > 1);
  const { terminal, fit } = active();
  fit.fit();
  $("size").textContent = `${terminal.cols} × ${terminal.rows}`;
  // Logs are read-only: no paste.
  $("paste").hidden = tab === "session" && session?.mode === "logs";
  $("paste").disabled = terminal.options.disableStdin;
  terminal.focus();
}
$("consoleVM").onchange = () => { send({ type: "console", vm: Number($("consoleVM").value) }); terminal.focus(); };
$("shell").onclick = () => view("shell");
$("back").onclick = $("docker").onclick = () => view("docker");
$("snapshots").onclick = () => view("snapshots");
$("session").onclick = () => view("session");
function disposeSession() {
  if (!session) return;
  session.ws.close();
  session.observer.disconnect();
  session.terminal.dispose();
  session = null;
  $("sessionTab").hidden = true;
}
$("closeTab").onclick = () => {
  if (!$("detail").hidden) view("docker");
  disposeSession();
  if ($("terminal").hidden) $("docker").focus();
  else terminal.focus();
};

async function openContainer(container, mode, timestamps = false) {
  if (session?.id === container.id && session.mode === mode && session.timestamps === timestamps &&
      session.ws.readyState < 2) return view("session");
  // Only one container session exists. Don't drop a live shell silently.
  if (session?.mode === "shell" && session.ws.readyState === WebSocket.OPEN &&
      !(session.id === container.id && mode === "shell") &&
      !await confirmAction("Close the open shell?", `Opening ${mode} for ${container.name} ends the shell in ${session.name}.`, "Close shell")) {
    return;
  }
  disposeSession();
  const logs = mode === "logs";
  $("sessionTab").hidden = $("detail").hidden = false;
  $("terminal").hidden = $("dashboard").hidden = $("snapshotView").hidden = true;
  $("closeTab").setAttribute("aria-label", `Close ${container.name} ${mode} tab`);
  $("sessionName").textContent = `${container.name} · ${mode}`;
  $("logs").setAttribute("aria-pressed", logs);
  $("exec").setAttribute("aria-pressed", !logs);
  $("exec").disabled = container.state !== "running";
  $("timestamps").hidden = $("pause").hidden = !logs;
  $("timestamps").setAttribute("aria-pressed", timestamps);
  $("pause").setAttribute("aria-pressed", false);
  $("pause").textContent = "Pause";
  $("logs").onclick = () => openContainer(container, "logs");
  $("exec").onclick = () => openContainer(container, "shell");
  $("timestamps").onclick = () => openContainer(container, "logs", !timestamps);
  const ws = connect(`${mode}/${container.id}${logs && timestamps ? "?timestamps=1" : ""}`);
  const options = logs ? { convertEol: true, disableStdin: true, cursorBlink: false, cursorInactiveStyle: "none" }
    : { disableStdin: true };
  session = { ...createTerminal($("output"), options), ws, id: container.id, name: container.name, mode, timestamps,
    paused: null };
  view("session");
  const term = session.terminal;
  if (logs) term.write("\x1b[?25l");
  $("pause").onclick = () => {
    const s = session;
    if (!s) return;
    if (s.paused) {
      for (const chunk of s.paused) term.write(chunk);
      s.paused = null;
    } else s.paused = [];
    $("pause").setAttribute("aria-pressed", !!s.paused);
    $("pause").textContent = s.paused ? "Resume" : "Pause";
  };
  ws.onmessage = ({ data }) => {
    if (session?.ws !== ws) return;
    if (data === "ready" && !logs) {
      term.options.disableStdin = false;
      bindInput(term, ws);
      if (!$("detail").hidden) {
        $("paste").disabled = false;
        term.focus();
      }
    } else if (typeof data !== "string") {
      const chunk = new Uint8Array(data);
      if (session.paused) session.paused.push(chunk);
      else term.write(chunk);
    }
  };
  ws.onclose = event => {
    if (session?.ws !== ws) return;
    term.options.disableStdin = true;
    if (!$("detail").hidden) $("paste").disabled = true;
    if (session.paused) $("pause").click();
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
  } catch { activity("Clipboard access denied. Use the browser’s Copy command.", 6000); }
  terminal.focus();
};
$("paste").onclick = async () => {
  const { terminal } = active();
  try { terminal.paste(await navigator.clipboard.readText()); }
  catch { activity("Clipboard access denied. Try Ctrl+V in the terminal.", 6000); }
  terminal.focus();
};
// A shell needs Tab and Escape itself, so another key has to lead out of it.
function shortcut(event) {
  if (event.ctrlKey && event.key === "F6") {
    event.preventDefault();
    if (event.type === "keydown") document.querySelector("nav [aria-selected=true]").focus();
    return false;
  }
  if (!event.ctrlKey || !event.shiftKey || !["KeyC", "KeyV"].includes(event.code)) return true;
  event.preventDefault();
  if (event.type === "keydown") $(event.code === "KeyC" ? "copy" : "paste").click();
  return false;
}
$("power").onclick = async () => {
  if (await confirmAction(lastState?.nodes > 1 ? "Shut down the cluster?" : "Shut down the VM?", "All containers stop. Docker data in RAM is lost; a --disk keeps it.", "Shut down", true)) {
    send({ type: "shutdown" });
  }
};

// ---- footer activity: visible from every tab --------------------------------
let activityTimer;
function activity(text, hideAfter) {
  clearTimeout(activityTimer);
  $("activity").textContent = text || "";
  if (hideAfter) activityTimer = setTimeout(() => { $("activity").textContent = ""; }, hideAfter);
}

// ---- feedback line, pull progress ------------------------------------------
// Success hides after a few seconds, errors stay until dismissed. While the
// VM imports an image (no progress of its own) the bar moves and elapsed
// time counts in a separate, unannounced span.
let ticker, hideTimer, phase, phaseStart;
const pullStep = { resolving: 0, downloading: 0, downloaded: 0, importing: 1, extracting: 1 };
function pullDetails(progress) {
  $("pullSteps").hidden = $("pullLayers").hidden = !progress;
  if (!progress) return;
  const step = pullStep[progress.phase];
  [...$("pullSteps").children].forEach((li, i) => {
    li.className = i < step ? "done" : "";
    if (i === step) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
  const list = progress.list || [];
  $("pullLayers").hidden = !list.length;
  $("layerRows").replaceChildren(...list.map(l => el("li", { className: l.state },
    el("code", { textContent: l.id }), el("span", { textContent: l.size ? bytes(l.size) : "" }),
    el("progress", { max: 1, value: l.state === "done" ? 1 : l.fraction ?? 0,
      className: l.state === "done" || l.fraction !== null ? "" : "idle", ariaLabel: `Layer ${l.id}` }),
    el("span", { textContent: l.state + (l.fraction === null ? "" : ` ${Math.floor(l.fraction * 100)}%`) }))));
}
function feedback(text, { error = false, progress, done = false, logs } = {}) {
  clearInterval(ticker);
  clearTimeout(hideTimer);
  $("feedback").hidden = !text;
  $("feedback").classList.toggle("error", error);
  $("feedback").classList.toggle("ok", done && !error);
  $("feedbackText").textContent = (done && !error ? "✓ " : "") + (text || "");
  $("elapsed").textContent = "";
  $("dismiss").hidden = !error;
  $("feedbackLogs").hidden = !logs;
  $("feedbackLogs").onclick = () => openContainer(logs, "logs");
  $("hint").hidden = true;
  const bar = $("pullBar");
  bar.hidden = !progress || progress.phase === "done" || error || done;
  pullDetails(bar.hidden ? null : progress);
  if (done && !error) hideTimer = setTimeout(() => { $("feedback").hidden = true; }, 6000);
  if (bar.hidden) return;
  if (progress.phase !== phase || progress.phase === "resolving") [phase, phaseStart] = [progress.phase, Date.now()];
  if (progress.fraction === null) {
    bar.removeAttribute("value");
    if (progress.phase === "importing") {
      $("hint").hidden = false;
      $("hint").textContent = "The emulated CPU unpacks the image. This usually takes 10–60 s.";
    }
    const tick = () => { $("elapsed").textContent = ` · ${Math.round((Date.now() - phaseStart) / 1000)} s`; };
    tick();
    ticker = setInterval(tick, 1000);
  } else {
    bar.value = progress.fraction;
    // Estimate from this step's own speed, once it has run long enough.
    const now = Date.now(), spent = now - phaseStart;
    if (spent < 3000 || progress.fraction < 0.05 || progress.fraction >= 1) return;
    const end = now + spent * (1 - progress.fraction) / progress.fraction;
    const tick = () => {
      const s = Math.max(0, (end - Date.now()) / 1000);
      $("elapsed").textContent = s < 5 ? " · a few seconds left" : ` · about ${s < 90 ? `${Math.ceil(s / 5) * 5} s` : `${Math.round(s / 60)} min`} left`;
    };
    tick();
    ticker = setInterval(tick, 1000);
  }
}
$("dismiss").onclick = () => { $("feedback").hidden = true; };

// ---- actions and locks ------------------------------------------------------
// Image and container actions run independently, so a long pull never
// blocks stopping a container.
const busy = { image: null, container: null, vm: null, workload: null };
function setBusy(kind, value) {
  busy[kind] = value;
  $("pullImage").disabled = !!busy.image;
  for (const b of document.querySelectorAll("[data-kind]")) {
    const blocked = !!busy[b.dataset.kind];
    b.disabled = blocked;
    b.title = blocked ? `Waiting for the current ${b.dataset.kind === "vm" ? "VM" : b.dataset.kind} action` : b.dataset.title || "";
  }
}
function actionButton(kind, label, title, onclick, className = "") {
  return el("button", { textContent: label, className, title, ariaLabel: title, onclick, disabled: !!busy[kind],
    dataset: { kind, title } });
}

function containerAction(c, action) {
  if (busy.container) return;
  const run = () => {
    if (!send({ type: "container", action, id: c.id })) return;
    if (started?.id === c.id) started = null;
    setBusy("container", { id: c.id, action });
    renderContainers(lastState);
  };
  if (action !== "remove") return run();
  confirmAction(`Remove ${c.name}?`, "Its writable layer is deleted. Named volumes are kept.", "Remove", true)
    .then(ok => ok && run());
}

// ---- VMs of a cluster ------------------------------------------------------
const names = list => list.length > 5 ? `${list.slice(0, 4).join(", ")} and ${list.length - 4} more` : list.join(", ");
async function vmAction(action, id) {
  if (busy.vm) return;
  if (action === "stop") {
    const own = (runningOn ?? []).filter(c => c.vm === id), running = own.filter(c => c.state === "running").map(c => c.name);
    const keep = lastState.storage === "disk";
    const stops = running.length ? `Running containers on it stop: ${names(running)}. ` : "No containers run on it. ";
    const data = keep ? "Its containers, volumes and images stay on its disk, and are back when you start the VM again."
      : "Everything on it is lost, because the data is in RAM" + (own.length ? `: its volumes and all of its containers (${names(own.map(c => c.name))}).` : ", including its volumes.");
    const pods = (lastState.kube?.pods ?? []).filter(pod => pod.vm === id && !pod.system);
    const moves = pods.length ? ` Kubernetes starts its pods on other VMs if it can: ${names(pods.map(pod => pod.name))}.` : "";
    if (!await confirmAction(`Shut down VM ${id}?`, stops + data + moves, "Shut down", true)) return;
  }
  if (busy.vm || !send({ type: "vm", action, id })) return;
  setBusy("vm", { action, id });
  feedback(action === "stop" ? `Shutting down VM ${id}…` : action === "add" ? `Adding a VM. This takes ${lastState.kube ? "two to three minutes" : "about half a minute"}…` : `Starting VM ${id}. This takes ${lastState.kube ? "two to three minutes" : "about half a minute"}…`);
  refresh();
}

// ---- containers -------------------------------------------------------------
let lastState, highlight;
const pendingLabel = { stop: "Stopping…", start: "Starting…", restart: "Restarting…", remove: "Removing…" };
function containerRow(c) {
  const row = el("tr");
  const pending = busy.container?.id === c.id ? busy.container.action : null;
  const failed = /^Exited \((?!0\))/.test(c.status || "");
  row.className = [c.state === "running" ? "running" : failed ? "failed" : "", c.id === highlight ? "fresh" : ""].join(" ");
  const consoleButton = (label, mode) => el("button", {
    textContent: label, title: mode === "logs" ? `Logs for ${c.name}` : `Open /bin/sh in ${c.name}`,
    ariaLabel: mode === "logs" ? `Logs for ${c.name}` : `Shell in ${c.name}`, onclick: () => openContainer(c, mode),
  });
  const name = cell(row, "Name", c.id ? consoleButton(c.name, "logs") : c.name);
  if (lastState?.nodes > 1 && c.vm) name.append(el("small", { textContent: `VM ${c.vm}` }));
  cell(row, "Image", ...breakable(c.image)).title = c.image;
  cell(row, "Status", pending ? el("em", { textContent: pendingLabel[pending] }) : c.status || c.state);
  const ports = cell(row, "Ports");
  if (!c.ports.length) ports.textContent = "—";
  for (const port of c.ports) {
    const { href, label } = typeof port === "string" ? { label: port } : port;
    const link = el(href ? "a" : "span", { textContent: label });
    if (href) Object.assign(link, { href, title: href, target: "_blank", rel: "noopener noreferrer" });
    if (port.error) link.append(el("small", { className: "portError", textContent: port.error }));
    ports.append(link);
  }
  const consoles = el("div", { className: "controls" });
  const lifecycle = el("div", { className: "controls" });
  cell(row, "Console", consoles);
  cell(row, "Actions", lifecycle);
  if (!c.id) return row;
  consoles.append(consoleButton("Logs", "logs"));
  if (c.state === "running") consoles.append(consoleButton("Shell", "shell"));
  const actions = c.state === "running" ? [["stop", "Stop"], ["restart", "Restart"]] : [["start", "Start"], ["remove", "Remove"]];
  for (const [action, label] of actions) {
    lifecycle.append(actionButton("container", label, `${label} ${c.name}`, () => containerAction(c, action), action));
  }
  if (lastState?.protocol >= 6) {
    lifecycle.append(actionButton("container", "Duplicate", `New container with the settings of ${c.name}`, () => duplicateDialog(c), "duplicate"));
  }
  return row;
}
// A container can start and exit at once, for example on a mistyped command.
// Follow a new one for a while and correct the success message.
let started = null; // { id, until }
function follow(id) {
  started = { id, until: Date.now() + 15000 };
  setTimeout(refresh, 1200);
}
function checkStarted(rows) {
  const c = started && rows.find(c => c.id === started.id);
  if (started && Date.now() > started.until) started = null;
  const exit = c && /^(?:Exited|Restarting) \((\d+)\)/.exec(c.status || "");
  if (!exit || !started) return;
  started = null;
  const failed = exit[1] !== "0";
  const hint = { 126: " The command could not be run.", 127: " The command was not found." }[exit[1]] ?? "";
  feedback(failed ? `${c.name} started, but exited with code ${exit[1]}.${hint}` : `${c.name} ran and finished.`, { error: failed, done: true, logs: c });
}
function renderContainers(state) {
  if (!state) return;
  const rows = state.containers || [];
  checkStarted(rows);
  const running = rows.filter(c => c.state === "running").length;
  $("count").textContent = state.containers ? `${running} running / ${rows.length} total` : "";
  $("empty").hidden = rows.length > 0;
  $("empty").textContent = !state.docker ? "Docker is disabled for this VM."
    : state.error ? "Could not reach Docker. Retrying…"
    : !state.ready ? state.progress || "Waiting for Docker Engine…" : "No containers yet. Run one from Images.";
  keepFocus(() => $("containerRows").replaceChildren(...rows.map(containerRow)));
}

// ---- images ----------------------------------------------------------------
const lists = { containers: "showContainers", images: "showImages", workloads: "showWorkloads", pods: "showPods", services: "showServices" };
function resources(shown) {
  for (const [list, button] of Object.entries(lists)) {
    $(list).hidden = list !== shown;
    $(button).setAttribute("aria-selected", list === shown);
  }
  $("pullImage").hidden = shown !== "images";
  $("count").textContent = "";
  refresh();
}
for (const [list, button] of Object.entries(lists)) $(button).onclick = () => resources(list);
$("pullImage").onclick = () => imageDialog("pull");
// Closing keeps typed settings unless the user agrees to drop them.
let baseline;
const formState = () => JSON.stringify(runSettings());
async function closeImageDialog() {
  const typed = !$("runOptions").hidden && !$("runOptions").inert && !busy[dialogAction?.kind] && formState() !== baseline;
  if (typed && !await confirmAction("Discard these settings?", "The container has not been started.", "Discard", true)) return;
  $("imageDialog").close();
}
$("cancelImage").onclick = closeImageDialog;
$("imageDialog").addEventListener("cancel", event => { event.preventDefault(); closeImageDialog(); });

// ---- run form ---------------------------------------------------------------
const commonCapabilities = ["IPC_LOCK", "IPC_OWNER", "NET_ADMIN", "SYS_ADMIN", "SYS_NICE", "SYS_PTRACE"];
const capabilityList = () => $("capAdd").value.split(/[\s,]+/).filter(Boolean).map(n => n.toUpperCase().replace(/^CAP_/, ""));
function showAdvanced() {
  const privileged = $("privileged").checked, added = capabilityList(), dropped = $("capDrop").value.trim();
  $("capabilities").disabled = privileged;
  $("capHelp").textContent = privileged ? "A privileged container already has every capability."
    : "Finer control than Privileged. Names work with or without CAP_, and ALL means every capability.";
  for (const chip of $("capChips").children) chip.setAttribute("aria-pressed", added.includes(chip.textContent));
  // Settings that matter stay visible while the section is closed.
  $("advancedSummary").textContent = privileged ? "" : [added.length && `${added.length} added`,
    dropped && `${dropped.split(/[\s,]+/).filter(Boolean).length} dropped`].filter(Boolean).join(", ");
}
$("capChips").append(...commonCapabilities.map(name => el("button", { type: "button", textContent: name, onclick: () => {
  const list = capabilityList();
  $("capAdd").value = (list.includes(name) ? list.filter(n => n !== name) : [...list, name]).join(", ");
  showAdvanced();
} })));
for (const id of ["privileged", "capAdd", "capDrop"]) $(id).addEventListener("input", showAdvanced);
function runSettings() {
  return { name: $("runName").value.trim(), ports: $("runPorts").value.trim(), command: $("runCommand").value.trim(),
    env: $("runEnv").value, privileged: $("privileged").checked, capAdd: $("capAdd").value, capDrop: $("capDrop").value };
}
function resetRunForm() {
  $("imageForm").reset();
  $("runPorts").placeholder = "8888:80, 8443:443";
  $("exposed").textContent = "Enter host:container pairs separated by commas.";
  $("keptNote").hidden = $("dialogError").hidden = true;
  $("advanced").open = false;
  $("runOptions").inert = false;
  $("submitImage").disabled = false;
  $("runEnv").rows = 3;
  $("runCommand").rows = 1;
  showAdvanced();
  baseline = formState();
}
function openRunDialog(title, subtitle, submit) {
  $("dialogTitle").textContent = title;
  $("selectedImage").textContent = subtitle;
  $("pullOptions").hidden = $("removeNote").hidden = true;
  $("reference").required = false;
  $("runOptions").hidden = false;
  $("submitImage").textContent = "Run";
  $("submitImage").classList.remove("danger");
  $("imageForm").onsubmit = submit;
}
// Fills the form with an existing container's settings. The new container is
// independent, so the original keeps running.
let duplicating = null;
function duplicateDialog(c) {
  if (busy.container) return;
  resetRunForm();
  duplicating = c;
  openRunDialog("New container from " + c.name, c.image, event => {
    event.preventDefault();
    if (busy.container || $("runOptions").inert) return;
    if (!send({ type: "container", action: "duplicate", id: c.id, ...runSettings() })) return;
    setBusy("container", { action: "duplicate" });
    dialogAction = { kind: "container", label: "Run" };
    $("dialogError").hidden = true;
    $("submitImage").disabled = true;
    $("submitImage").textContent = "Starting…";
  });
  $("runOptions").inert = $("submitImage").disabled = true;
  $("submitImage").textContent = "Loading…";
  send({ type: "settings", id: c.id });
  $("imageDialog").showModal();
}
function freeName(name) {
  const taken = new Set((lastState?.containers || []).map(c => c.name));
  const base = name.replace(/-\d+$/, "");
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
function onSettings({ id, settings, error }) {
  if (!$("imageDialog").open || duplicating?.id !== id) return;
  $("submitImage").textContent = "Run";
  if (error) {
    $("dialogError").hidden = false;
    $("dialogError").textContent = error;
    return;
  }
  $("runOptions").inert = $("submitImage").disabled = false;
  $("runName").value = freeName(settings.name);
  for (const [field, value] of [["runPorts", settings.ports], ["runEnv", settings.env], ["runCommand", settings.command],
    ["capAdd", settings.capAdd], ["capDrop", settings.capDrop]]) $(field).value = value;
  $("privileged").checked = settings.privileged;
  $("advanced").open = !!settings.capAdd || !!settings.capDrop;
  $("runEnv").rows = Math.min(10, Math.max(3, settings.env.split("\n").length));
  $("runCommand").rows = Math.min(6, settings.command.split("\n").length);
  if (settings.moved?.length) {
    $("exposed").textContent = settings.moved.map(m => `Port ${m.from} is not free, so this uses ${m.to}.`).join(" ");
  } else suggestPorts(settings.exposed);
  $("keptNote").hidden = !settings.kept.length;
  $("keptNote").textContent = `Also copied: ${settings.kept.join(", ")}.`;
  showAdvanced();
  baseline = formState();
  $("runName").focus();
  $("runName").select();
}
// Suggest host ports for what the image exposes. Low ports need root on the
// host, so offer an unprivileged port for them.
function suggestPorts(ports) {
  if (!ports?.length) return;
  const suggestion = ports.map(p => {
    const [port, proto] = p.split("/");
    return `${+port < 1024 ? 8000 + +port : port}:${port}${proto === "udp" ? "/udp" : ""}`;
  }).join(", ");
  $("exposed").textContent = `The image exposes ${ports.join(", ")}. For example: ${suggestion}`;
  if (!$("runPorts").value) $("runPorts").placeholder = suggestion;
}

let dialogAction = null; // { kind, label } of the action whose result the dialog waits for
function imageDialog(action, image) {
  const pulling = action === "pull";
  const reference = image?.tag || image?.id || "";
  const form = $("imageForm");
  resetRunForm();
  duplicating = null;
  $("dialogTitle").textContent = { run: "Run container", remove: "Remove image", pull: "Pull image" }[action];
  $("selectedImage").textContent = pulling ? "" : reference;
  $("pullOptions").hidden = !pulling;
  $("reference").required = pulling;
  $("reference").value = pulling ? reference : "";
  $("runOptions").hidden = action !== "run";
  $("removeNote").hidden = action !== "remove";
  $("submitImage").textContent = { run: "Run", remove: "Remove", pull: "Pull" }[action];
  $("submitImage").classList.toggle("danger", action === "remove");
  if (action === "run") send({ type: "inspect", id: image.id, purpose: "run" });
  form.onsubmit = event => {
    event.preventDefault();
    if (busy.image) return;
    const target = pulling ? $("reference").value.trim() : reference;
    const sent = send({
      type: "image", action, reference: target, id: image?.id,
      ...(action === "run" && runSettings()),
    });
    if (!sent) return;
    setBusy("image", { action, reference: target });
    // Keep the dialog open, so a bad name, port or variable can be corrected.
    // A pull closes it once the image is found and the download starts.
    dialogAction = { kind: "image", label: { run: "Run", remove: "Remove", pull: "Pull" }[action] };
    $("dialogError").hidden = true;
    $("submitImage").disabled = true;
    $("submitImage").textContent = { run: "Starting…", remove: "Removing…", pull: "Looking it up…" }[action];
  };
  $("imageDialog").showModal();
  $(pulling ? "reference" : action === "run" ? "runName" : "cancelImage").focus();
}
$("imageDialog").addEventListener("close", () => { dialogAction = duplicating = null; });

let openDetail = null; // image ID whose detail row is open
const details = new Map();
const openSections = new Set(); // "<image id>:layers" and ":labels" that are expanded
function section(imageId, name, summary, ...content) {
  const key = `${imageId}:${name}`;
  const node = el("details", { open: openSections.has(key) }, el("summary", { textContent: summary }), ...content);
  node.addEventListener("toggle", () => node.open ? openSections.add(key) : openSections.delete(key));
  return node;
}
function detailRow(image) {
  const info = details.get(image.id);
  const td = el("td", { colSpan: 5, className: "imageDetail" });
  if (!info) td.textContent = "Loading details…";
  else if (info.error) td.textContent = info.error;
  else {
    const fields = [
      ["Image ID", info.id],
      ["Digest", info.digests.join("\n") || "None (built or loaded locally)"],
      ["Platform", info.platform],
      ["Created", `${new Date(info.created).toISOString().slice(0, 16).replace("T", " ")} (${ago(Date.parse(info.created) / 1000)})`],
      ["Entrypoint", info.entrypoint?.join(" ") || "—"],
      ["Command", info.cmd?.join(" ") || "—"],
      ["Working dir / user", `${info.workdir || "/"} · ${info.user || "root"}`],
      ["Exposed ports", info.ports.join(", ") || "None"],
      ["Volumes", info.volumes.join(", ") || "None"],
    ];
    const grid = el("dl", { className: "facts" }, ...fields.map(([k, v]) => el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v }))));
    const env = el("div", {}, el("h3", { textContent: `Environment (${info.env.length})` }),
      el("pre", { textContent: info.env.map(e => `${e.key}=${e.value ?? "•••• (hidden)"}`).join("\n") || "None" }));
    const used = el("div", {}, el("h3", { textContent: `Used by (${info.containers.length})` }),
      info.containers.length ? el("ul", {}, ...info.containers.map(c => el("li", {},
        el("button", { textContent: c.name, title: `Logs for ${c.name}`, onclick: () => openContainer({ ...c, ports: [] }, "logs") }),
        ` ${c.state}`))) : el("p", { textContent: "No containers." }));
    const layers = section(info.id, "layers", `Layers (${info.layers.length})`,
      el("ol", {}, ...info.layers.map(l => el("li", {}, el("span", { className: "size", textContent: bytes(l.size) }), ` ${l.by}`))));
    const labels = info.labels.length ? section(info.id, "labels", `Labels (${info.labels.length})`,
      el("pre", { textContent: info.labels.map(([k, v]) => `${k}=${v}`).join("\n") })) : null;
    td.append(grid, el("div", { className: "columns" }, env, used), layers, labels ?? "");
  }
  const row = el("tr", { className: "detailRow" });
  row.append(td);
  return row;
}
let imagesShown = "";
function renderImages(state, force = false) {
  const images = state.images || [];
  $("count").textContent = images.length ? `${images.length} local` : "";
  $("noImages").hidden = !!images.length;
  $("noImages").textContent = state.imageError ? "Cannot list local images. Retrying…" : "No local images. Pull an image to get started.";
  // Polling returns the same list most of the time. Rebuilding it would
  // reset scroll positions inside the detail row and steal focus.
  const signature = JSON.stringify([images, openDetail, !!busy.image, openDetail && details.get(openDetail.slice(0, 71))]);
  if (!force && signature === imagesShown) return;
  imagesShown = signature;
  keepFocus(() => buildImages(images));
}
function buildImages(images) {
  const rows = [];
  for (const image of images) {
    const key = image.id + (image.tag || "");
    const row = el("tr");
    const open = openDetail === key;
    const toggle = el("button", {
      className: "disclosure", textContent: `${open ? "▾" : "▸"} ${image.tag || "Untagged"}`,
      ariaExpanded: open, title: open ? "Hide details" : "Show details",
      onclick: () => {
        openDetail = open ? null : key;
        if (!open && !details.has(image.id)) send({ type: "inspect", id: image.id });
        renderImages(lastState, true);
      },
    });
    cell(row, "Image", toggle);
    const id = cell(row, "ID", image.id.replace(/^sha256:/, "").slice(0, 12));
    id.title = image.id;
    cell(row, "Size", bytes(image.size));
    const created = cell(row, "Created", ago(image.created));
    created.title = new Date(image.created * 1000).toISOString().slice(0, 10);
    const controls = el("div", { className: "controls" });
    cell(row, "Actions", controls);
    for (const [action, label, title] of [["run", "Run", "Start a new container"],
      ["pull", "Update", "Pull this tag again to get a newer version"], ["remove", "Remove", "Remove this tag or image"]]) {
      if (!image.tag && action === "pull") continue;
      controls.append(actionButton("image", label, `${title}: ${image.tag || "untagged image"}`, () => imageDialog(action, image), action));
    }
    rows.push(row);
    if (open) rows.push(detailRow(image));
  }
  $("imageRows").replaceChildren(...rows);
}

// ---- Kubernetes ------------------------------------------------------------
function system(row, item) { row.classList.toggle("system", item.system); }
function workloadAction(item, action, replicas) {
  const id = `${item.kind}/${item.namespace}/${item.name}`;
  if (busy.workload || !send({ type: "workload", action, id, replicas })) return;
  setBusy("workload", { id, action });
}
function renderWorkloads({ workloads }) {
  $("count").textContent = `${workloads.filter(item => item.ready >= item.wanted).length} ready / ${workloads.length} total`;
  $("noWorkloads").hidden = workloads.length > 0;
  keepFocus(() => $("workloadRows").replaceChildren(...workloads.map(item => {
    const row = el("tr"), { name, wanted, ready } = item, done = item.current && item.updated >= wanted && ready >= wanted;
    row.className = item.failure ? "failed" : done && wanted ? "running" : "";
    system(row, item);
    cell(row, "Name", name, item.kind === "Deployment" ? "" : el("small", { textContent: item.kind }));
    cell(row, "Namespace", item.namespace);
    cell(row, "Image", ...breakable(item.image)).title = item.image;
    const button = (label, title, action, replicas) => actionButton("workload", label, title, () => workloadAction(item, action, replicas));
    const status = cell(row, "Pods ready", `${ready} of ${wanted}`, el("small", { textContent: item.failure ? "Failed" : !wanted ? "Stopped" : done ? "" : "Updating…" }));
    if (item.failure) status.title = item.failure;
    cell(row, "Created", ago(item.created));
    const controls = el("div", { className: "controls" });
    if (item.kind !== "DaemonSet") {
      const fewer = button("−", `One pod less for ${name}`, "scale", wanted - 1);
      fewer.disabled ||= wanted === 0;
      controls.append(fewer, button("+", `One pod more for ${name}`, "scale", wanted + 1));
    }
    controls.append(button("Restart", `Replace the pods of ${name} one after the other`, "restart"));
    cell(row, "Actions", controls);
    return row;
  })));
}
function renderPods({ pods }) {
  $("count").textContent = `${pods.filter(pod => pod.running && pod.ready === pod.containers).length} ready / ${pods.length} total`;
  $("noPods").hidden = pods.length > 0;
  keepFocus(() => $("podRows").replaceChildren(...pods.map(pod => {
    const row = el("tr"), target = { id: `pod/${pod.namespace}/${pod.name}`, name: pod.name, state: pod.running ? "running" : "" };
    const bad = /Error|BackOff|Failed|Invalid|Killed/.test(pod.status);
    row.className = pod.ready === pod.containers ? "running" : bad ? "failed" : "";
    system(row, pod);
    const open = (label, mode) => el("button", { textContent: label, ariaLabel: `${mode === "logs" ? "Logs for" : "Shell in"} ${pod.name}`, onclick: () => openContainer(target, mode) });
    cell(row, "Name", open(pod.name, "logs"), el("small", { textContent: pod.vm ? `VM ${pod.vm}` : "No VM yet" }));
    cell(row, "Namespace", pod.namespace);
    cell(row, "Image", ...breakable(pod.image)).title = pod.image;
    cell(row, "Status", pod.status + (pod.running && pod.ready < pod.containers ? " (not ready)" : ""),
      pod.restarts ? el("small", { textContent: `${pod.restarts} restart${pod.restarts === 1 ? "" : "s"}` }) : "");
    cell(row, "Created", ago(pod.created));
    cell(row, "Console", el("div", { className: "controls" }, open("Logs", "logs"), pod.running ? open("Shell", "shell") : null));
    return row;
  })));
}
function renderServices({ services }) {
  $("count").textContent = `${services.length} total`;
  $("noServices").hidden = services.length > 0;
  keepFocus(() => $("serviceRows").replaceChildren(...services.map(item => {
    const row = el("tr");
    system(row, item);
    cell(row, "Name", item.name);
    cell(row, "Namespace", item.namespace);
    cell(row, "Type", item.type);
    cell(row, item.kind === "Ingress" ? "Services" : "Ports", item.detail || "—");
    cell(row, "Address", ...(item.links.length ? item.links.map(({ label, href }) => el("div", {}, href
      ? el("a", { textContent: label, href, title: href, target: "_blank", rel: "noopener noreferrer" }) : label)) : ["Only inside the cluster"]));
    return row;
  })));
}

// ---- status ----------------------------------------------------------------
// A cluster also shows each VM: one can be busy while the others wait.
function vmUsage({ vms, slots }, containers) {
  $("vms").hidden = !vms;
  if (!vms) return;
  const cards = (slots ?? vms.map((_, i) => ({ vm: i + 1, state: "running" }))).map(({ vm, state }, i) => {
    const u = vms[i], title = el("dt", { textContent: `VM ${vm}` });
    if (state !== "running" || !u) {
      const text = { off: "Shut down", starting: "Starting…", stopping: "Shutting down…" }[state] ?? "—";
      return el("div", { className: "off" }, title, el("dd", { textContent: text }),
        state === "off" ? actionButton("vm", "Start", `Start VM ${vm}`, () => vmAction("start", vm)) : null);
    }
    // VM 1 manages the cluster.
    if (slots && vm > 1) title.append(actionButton("vm", "Shut down", `Shut down VM ${vm}`, () => vmAction("stop", vm), "stop"));
    const running = containers?.filter(c => c.vm === i + 1 && c.state === "running").length;
    const cpu = Number.isFinite(u.cpu) ? u.cpu : 0;
    return el("div", {}, title, el("dd", { textContent: `${cpu.toFixed(0)}% CPU` }),
      el("meter", { min: 0, max: 100, value: cpu, ariaLabel: `CPU of VM ${i + 1}` }),
      el("small", { textContent: `${bytes(u.memory)} of ${bytes(u.memoryTotal)} RAM${running === undefined ? "" : ` · ${running} running`}` }));
  });
  if (slots && slots.length < 8) cards.push(el("div", { className: "add" }, actionButton("vm", "+ Add VM", "Add a VM to the cluster", () => vmAction("add"))));
  keepFocus(() => $("vms").replaceChildren(...cards));
}
function usage(u) {
  const group = document.querySelector(".usage");
  const readings = { cpu: u?.cpu, ram: u?.memory, network: u?.rx, used: u?.storage };
  for (const [id, value] of Object.entries(readings)) $(id).parentElement.hidden = !Number.isFinite(value);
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
  $("capacity").textContent = u.capacity ? `of ${bytes(u.capacity)} on disk` : "Docker and containerd, in RAM";
}
let runningOn, kubeShown = false;
function render(state) {
  lastState = state;
  if (state.k3s && !kubeShown) {
    kubeShown = true;
    $("showWorkloads").hidden = $("showPods").hidden = $("showServices").hidden = false;
    $("title").textContent = $("docker").lastChild.textContent = "Kubernetes";
    if (!$("containers").hidden) resources("workloads");
  }
  const consoles = state.slots?.filter(slot => slot.state !== "off").map(({ vm }) => vm) ?? Array.from({ length: state.nodes }, (_, i) => i + 1);
  if (state.nodes > 1 && consoles.join() !== [...$("consoleVM").options].map(option => Number(option.value) + 1).join()) {
    const shown = $("consoleVM").value;
    $("consoleVM").replaceChildren(...consoles.map(vm => el("option", { value: vm - 1, textContent: `VM ${vm}` })));
    $("consoleVM").value = consoles.includes(Number(shown) + 1) ? shown || 0 : 0;
    $("consoleVM").hidden = $("terminal").hidden;
    $("cpuLabel").textContent = "CPU of all VMs";
    $("ramLabel").textContent = "RAM used in all VMs";
    $("power").title = "Shut down the cluster";
    $("power").setAttribute("aria-label", "Shut down the cluster");
  }
  // With --no-docker there is nothing to show, so the tab stays hidden. It
  // starts hidden and appears with the first status reply.
  $("docker").hidden = !state.docker;
  if (!state.docker && !$("dashboard").hidden) view("shell");
  $("showImages").hidden = !(state.protocol >= 3 && state.ready && state.docker);
  if (!$("dashboard").hidden) {
    usage(state.usage);
    if (state.containers) runningOn = state.containers;
    vmUsage(state, runningOn);
    const notice = $("notice");
    notice.hidden = state.protocol === protocol;
    notice.textContent = state.protocol > protocol ? "Dashboard updated. Reload this window to use the new controls."
      : "Older launcher running. All dashboard features will be available on the next launch.";
  }
  $("state").textContent = state.ready ? "Running" : "Starting";
  $("state").classList.toggle("running", state.ready);
  $("memory").textContent = (state.nodes > 1 ? `${state.slots?.filter(slot => slot.state === "running").length ?? state.nodes} VMs × ` : "") + state.mem + " MiB";
  $("ip").textContent = state.ip || "—";
  $("storage").textContent = state.storage === "tmpfs" ? "RAM" : state.storage === "disk" ? "a disk image" : state.storage || "—";
  $("version").textContent = !state.docker ? "Docker disabled" : state.version ? `${state.kube?.version ? `Kubernetes ${state.kube.version} · ` : ""}Docker ${state.version}` : state.progress || "Docker starting…";
  if (state.name) { document.title = `${state.name} · tinydock`; $("machine").textContent = state.name; }
  $("uptime").textContent = duration(Date.now() - state.started);
  if (state.ready && state.docker && !$("dashboard").hidden) {
    // Switching lists while a refresh is in flight needs a fresh response.
    if (!$("images").hidden) {
      if (state.images || state.imageError) return renderImages(state);
      return refresh();
    }
    if (!$("workloads").hidden) return state.kube ? renderWorkloads(state.kube) : undefined;
    if (!$("pods").hidden) return state.kube ? renderPods(state.kube) : undefined;
    if (!$("services").hidden) return state.kube ? renderServices(state.kube) : undefined;
    if (!state.error && !state.containers) return refresh();
  } else if (state.ready && state.docker) return;
  renderContainers(state);
}

// ---- messages ----------------------------------------------------------------
function onAction(message) {
  const kind = message.type;
  if (!message.done) {
    if (message.action === "pull" && $("imageDialog").open && dialogAction?.label === "Pull") {
      if (message.progress?.phase === "resolving") return;
      $("imageDialog").close();
    }
    feedback(message.text, { progress: message.progress });
    if (busy.image?.action === "pull") activity(`${message.text}`);
    return;
  }
  const pending = busy[kind];
  setBusy(kind, null);
  if (dialogAction?.kind === kind && $("imageDialog").open) {
    if (message.error) {
      // Leave the dialog and its fields as they are, with the error inside.
      $("dialogError").hidden = false;
      $("dialogError").textContent = message.text;
      $("submitImage").disabled = false;
      $("submitImage").textContent = dialogAction.label;
      return;
    }
    $("imageDialog").close();
  }
  if (pending?.action === "pull") activity(message.error ? "" : `✓ ${message.text}`, 6000);
  feedback(message.text, { error: message.error, done: true });
  if (!message.error && (message.container || (kind === "container" && ["start", "restart"].includes(message.action)))) follow(message.container || message.id);
  if (message.container && !message.error) {
    // A new container: show it and point it out.
    highlight = message.container;
    setTimeout(() => { highlight = null; }, 5000);
    resources("containers");
    return;
  }
  refresh();
}
// Pulls started elsewhere, such as docker pull in a terminal. The page's own
// action keeps the progress area; otherwise the oldest pull has it.
const pulls = new Map();
function onPull(message) {
  if (message.done) pulls.delete(message.id);
  else pulls.set(message.id, message);
  if (message.done) refresh();
  if (busy.image) return;
  if (message.done && (message.error || !pulls.size)) {
    feedback(message.error ? `${message.reference}: ${message.text}` : message.text, { error: message.error, done: true });
    activity(message.error ? "" : `✓ ${message.text}`, 6000);
  } else showPull();
}
function showPull() {
  const [first] = pulls.values();
  if (!first) return;
  const more = pulls.size > 1 ? ` (and ${pulls.size - 1} more)` : "";
  const text = `${first.reference}${more}: ${first.text}`;
  feedback(text, { progress: first.progress });
  activity(text);
}
function onInspect(message) {
  const info = message.image ?? { error: message.error };
  details.set(message.id, info);
  if ($("imageDialog").open && !$("runOptions").hidden && !duplicating) suggestPorts(info.ports);
  if (lastState?.images) renderImages(lastState, true);
}
socket.onopen = () => {
  bindInput(terminal, socket);
  if (!$("terminal").hidden) view("shell");
  refresh();
};
// ---- snapshots -------------------------------------------------------------
function loadSnapshots() { send({ type: "snapshots" }); }
$("refreshSnapshots").onclick = loadSnapshots;
function restoreCommand(dir) {
  const quoted = /^[\w@.\/:\\-]+$/.test(dir) ? dir : dir.startsWith("/") ? `'${dir.replaceAll("'", "'\\''")}'` : `"${dir}"`;
  return `tinydock snapshot restore ${quoted}`;
}
function copyButton(ariaLabel, text, disabled = false, label = "Copy command") {
  const button = el("button", { textContent: label, title: text, ariaLabel, disabled });
  button.onclick = async () => {
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
    catch { button.textContent = "Clipboard denied"; }
    setTimeout(() => { button.textContent = label; }, 2000);
  };
  return button;
}
function renderCopies({ copies }) {
  $("copies").hidden = !copies.length;
  $("copyRows").replaceChildren(...copies.map(({ id, dir, name, state, error, dockerHost, ports = [] }) => {
    const row = el("tr"), label = name || dir.split(/[\/\\]/).pop();
    cell(row, "VM", el("strong", { textContent: label }));
    cell(row, "State", state === "ended" ? `Stopped: ${error}` : { starting: "Starting…", running: "Running", stopping: "Stopping…" }[state]);
    cell(row, "DOCKER_HOST", ...(dockerHost ? [copyButton(`Copy DOCKER_HOST of ${label}`, dockerHost, false, dockerHost)] : ["—"]));
    cell(row, "Ports", ...(ports.length ? ports.flatMap((port, i) => [i ? " " : "", el("a", { href: `http://${port}/`, target: "_blank", rel: "noopener noreferrer", textContent: port })]) : ["—"]));
    cell(row, "Actions", el("button", { textContent: state === "ended" ? "Dismiss" : "Stop", ariaLabel: `${state === "ended" ? "Dismiss" : "Stop"} ${label}`, disabled: state === "stopping",
      onclick: () => send({ type: "copy", action: "stop", id }) }));
    return row;
  }));
}
function renderSnapshots({ snapshots = [], error }) {
  $("snapshotCount").textContent = snapshots.length || "";
  $("noSnapshots").hidden = snapshots.length > 0;
  $("noSnapshots").textContent = error ? `Cannot read the snapshots: ${error}` : "No snapshots yet. Save one with: tinydock snapshot save DIR -- COMMAND";
  $("snapshotRows").replaceChildren(...snapshots.map(({ dir, name, title, docker, bytes: size, saved, made, works, needs }) => {
    const row = el("tr"), label = name || title || dir.split(/[\/\\]/).pop();
    cell(row, "Snapshot", el("strong", { textContent: label }), el("br"), el("small", {}, ...breakable(dir)));
    cell(row, "Saved", el("span", { textContent: ago(Date.parse(saved) / 1000), title: new Date(saved).toLocaleString() }));
    cell(row, "Size", bytes(size));
    cell(row, "Saved with", made.tinydock ? `tinydock ${made.tinydock}${docker ? "" : ", without Docker"}` : "An older tinydock", el("br"),
      el("small", { textContent: [made.emulator && `emulator ${made.emulator}`, made.image && `VM image ${made.image}`, `Node.js ${made.node}`].filter(Boolean).join(" · ") }));
    cell(row, "Works here", works ? "Yes" : works === false ? `No, needs ${needs.join(", ")}` : "Unknown");
    const start = docker
      ? el("button", { textContent: "Start", title: "Start a new VM from this snapshot", ariaLabel: `Start a VM from ${label}`, disabled: works !== true,
        onclick: () => { start.disabled = true; setTimeout(() => { start.disabled = false; }, 2000); send({ type: "copy", action: "start", dir }); } })
      : copyButton(`Copy the command that uses ${label}`, restoreCommand(dir) + ' --exec "COMMAND"', works === false);
    cell(row, "New VM", start);
    return row;
  }));
}

let replay = true;
socket.onmessage = ({ data }) => {
  if (typeof data !== "string") {
    // Redraw the initial scrollback after fitting the terminal to the page.
    terminal.write(new Uint8Array(data), replay ? () => terminal.refresh(0, terminal.rows - 1) : undefined);
    replay = false;
    return;
  }
  const message = JSON.parse(data);
  if (message.type === "console") {
    terminal.reset();
    replay = true;
    $("consoleVM").value = message.vm;
    return;
  }
  if (["image", "container", "vm", "workload"].includes(message.type)) return onAction(message);
  if (message.type === "inspect") return onInspect(message);
  if (message.type === "pull") return onPull(message);
  if (message.type === "copies") return renderCopies(message);
  if (message.type === "snapshots") return renderSnapshots(message);
  if (message.type === "settings") return onSettings(message);
  statusPending = false;
  render(message);
};
const poll = setInterval(() => {
  if (!document.hidden && (!$("dashboard").hidden || !$("state").classList.contains("running"))) refresh();
}, 3000);
socket.onclose = event => {
  clearInterval(poll);
  clearInterval(ticker);
  for (const id of ["imageDialog", "confirmDialog"]) $(id).close();
  if (busy.image || busy.container || busy.vm || busy.workload) feedback("Disconnected. Check Docker for the action result.", { error: true, done: true });
  setBusy("image", true);
  setBusy("container", true);
  setBusy("vm", true);
  setBusy("workload", true);
  terminal.options.disableStdin = true;
  $("refresh").disabled = $("refreshSnapshots").disabled = true;
  $("state").className = "";
  $("state").textContent = "Disconnected";
  // Make the state obvious and give a way back. Another tab taking over
  // (4000) is a choice, a lost connection is not.
  document.body.classList.add("offline");
  $("banner").hidden = false;
  const takeover = event.code === 4000;
  $("bannerText").textContent = takeover ? "This console is open in another tab."
    : event.reason === "VM shutting down" ? "The VM has shut down." : `Disconnected${event.reason ? `: ${event.reason}` : ""}.`;
  $("bannerAction").textContent = takeover ? "Use this tab" : "Reconnect";
  $("bannerAction").hidden = event.reason === "VM shutting down";
  $("bannerAction").onclick = () => location.reload();
};
