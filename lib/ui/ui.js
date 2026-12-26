const $ = id => document.getElementById(id);
const token = location.hash.slice(1);

async function call(action, body) {
  const response = await fetch("/api/" + action, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token }, body: body && JSON.stringify(body), cache: "no-store" });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(answer.message ?? "The request failed"), { status: response.status });
  return answer;
}
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false && child !== ""));
  return node;
}
const size = n => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + " GB" : Math.max(1, Math.round(n / 2 ** 20)) + " MB";
function time(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h} h ${m % 60} min` : m ? `${m} min` : `${s} s`;
}
// Under the home folder, as people write it. A button or tooltip has the whole path.
const short = file => state?.home && file.startsWith(state.home + state.separator) ? "~" + file.slice(state.home.length) : file;
const REACH = { public: "only the internet", none: "nothing", lan: "only your local network" };
const count = (n, thing) => `${n} ${thing}${n === 1 ? "" : "s"}`;
const BY = { terminal: "a terminal", detach: "a command with --detach", program: "a program" };
const base = file => file.split(/[\/\\]/).filter(Boolean).pop();
function complain(error) { $("message").firstChild.textContent = error.message ?? error; $("message").hidden = false; $("message").scrollIntoView({ block: "nearest" }); }
$("message").lastChild.onclick = () => { $("message").hidden = true; };

// One request for each button at a time. The page shows the new state at once.
const busy = new Set();
async function act(key, action, body) {
  if (busy.has(key)) return;
  busy.add(key);
  render();
  try { return await call(action, body); } catch (error) { complain(error); }
  finally { busy.delete(key); await refresh(); }
}
function confirmAction(title, text, ok) {
  return new Promise(resolve => {
    const dialog = $("confirmDialog");
    $("confirmTitle").textContent = title;
    $("confirmText").textContent = text;
    $("confirmOk").textContent = ok;
    $("confirmOk").className = "danger";
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
    dialog.showModal();
    $("confirmCancel").focus();
  });
}
function button(key, textContent, onclick, props = {}) {
  const node = el("button", { textContent, onclick, ...props });
  node.dataset.key = key;
  if (busy.has(key)) node.disabled = true;
  return node;
}
function copyText(key, text, name) {
  return button(key, copied === key ? "Copied" : text, async () => {
    try { await navigator.clipboard.writeText(text); copied = key; render(); setTimeout(() => { copied = undefined; render(); }, 1500); }
    catch { complain("The browser did not allow copying"); }
  }, { className: "inline", title: "Copy", ariaLabel: `Copy ${name}` });
}
let copied;

function card(kind, title, about, lines, buttons) {
  return el("article", { className: "card " + kind, ariaLabel: title }, el("h2", { title }, title, el("span", { textContent: about })),
    ...lines.filter(Boolean), el("div", { className: "buttons" }, ...buttons.filter(Boolean)));
}
const line = (...content) => el("p", {}, ...content);
const KINDS = { swarm: "Docker cluster", docker: "Docker cluster", k3s: "Kubernetes", cluster: "Docker cluster", linux: "Linux", copy: "Copy of a snapshot" };

function runningCard(machine) {
  const { name, pid, type, vms, by, started, disk, snapshot, dockerHost, kubeconfig, network, shareDir, ports = [], containers, checkpoint, message, error } = machine;
  const key = `${name} ${pid}`, one = type === "vm", state = machine.stopping ? "stopping" : error ? "error" : vms[0]?.state ?? "starting", id = { name, pid };
  const ready = state === "ready", keeps = disk && !snapshot;
  const kind = one ? snapshot ? "Copy of " + base(snapshot) : dockerHost ? "Docker" : "Linux" : `${KINDS[type] ?? "Cluster"}${vms.length ? `, ${count(vms.length, "VM")}` : ""}`;
  const about = [{ ready: kind, paused: `${kind}, paused`, starting: "Starting", stopping: "Stopping" }[state] ?? "Does not answer", state !== "stopping" && started && time(Date.now() - started)].filter(Boolean).join(" · ");
  const open = async () => {
    // Before the answer, while the browser still allows a new window
    const window = globalThis.open("about:blank", "_blank");
    const answer = await act(key + " open", "open", id);
    if (!window) { if (answer) complain("The browser blocked the new window. Allow windows for this page"); return; }
    if (answer) { window.opener = null; window.location.replace(answer.url); } else window.close();
  };
  const stop = async () => {
    const lost = keeps ? `${one && !dockerHost ? "Its files and programs stay" : "Its containers, images and volumes stay"} on the disk, and you can start it again here.` : snapshot ? "What changed since it was started is lost. The snapshot stays as it is." : "Everything in it is lost: containers, images and files. It keeps its data in memory.";
    const other = BY[by] ? ` It was started by ${BY[by]}, not by this page.` : "";
    if ((keeps && !other) || await confirmAction(`Stop ${name}?`, lost + other, keeps ? "Stop" : "Stop and lose it")) act(key + " stop", "stop", id);
  };
  const back = async () => {
    if (await confirmAction(`Take ${name} back?`, `It goes back to how it was ${time(Date.now() - checkpoint)} ago. Everything since then is lost.`, "Go back")) act(key + " reset", "reset", id);
  };
  return card(ready ? "ready" : state === "error" ? "error" : "busy", name, about, [
    message && line(message), error && el("p", { className: "wrong", textContent: error }),
    ready && dockerHost && line("DOCKER_HOST ", copyText(key + " host", dockerHost, `DOCKER_HOST of ${name}`), containers === undefined ? "" : ` · ${count(containers, "container")} running`),
    ready && kubeconfig && line("KUBECONFIG ", copyText(key + " kube", kubeconfig, `KUBECONFIG of ${name}`)),
    ports.length > 0 && line(ports.map(({ port, href, container }) => el("a", { href, target: "_blank", rel: "noopener noreferrer", textContent: `${container} ${port}`, title: href }))),
    checkpoint && line(`Checkpoint from ${time(Date.now() - checkpoint)} ago`),
    ["ready", "paused"].includes(state) && line(keeps ? el("span", { textContent: `${one && !dockerHost ? "All of it is" : "Docker's data is"} on ${short(disk)}`, title: disk }) : el("span", { className: "lost", textContent: "Lost when it stops" }), ` · ${size(vms.reduce((sum, { mem }) => sum + (mem ?? 0), 0) * 2 ** 20)} memory`,
      shareDir ? ` · shares ${short(shareDir)}` : "", network !== undefined ? ` · can reach ${REACH[network] ?? `only ${network}`}` : "", BY[by] ? ` · started by ${BY[by]}` : ""),
  ], state === "stopping" ? [] : state === "starting" ? [button(key + " stop", "Cancel", () => act(key + " stop", "stop", id), { ariaLabel: `Cancel ${name}` })] : [
    ready && button(key + " open", busy.has(key + " open") ? "Opening…" : "Open", open, { className: "primary", title: "Its containers, and a shell in it", ariaLabel: `Open ${name}` }),
    one && ready && button(key + " checkpoint", busy.has(key + " checkpoint") ? "Remembering…" : "Checkpoint", () => act(key + " checkpoint", "checkpoint", id), { title: `Remember it as it is now, to go back to later${checkpoint ? ". It replaces the one from " + time(Date.now() - checkpoint) + " ago" : ""} (tinydock checkpoint)`, ariaLabel: `Checkpoint of ${name}` }),
    one && ready && checkpoint && button(key + " reset", busy.has(key + " reset") ? "Going back…" : "Go back", back, { title: `To the checkpoint made ${time(Date.now() - checkpoint)} ago (tinydock reset)`, ariaLabel: `Take ${name} back to its checkpoint` }),
    one && (ready || state === "paused") && button(key + " pause", ready ? "Pause" : "Resume", () => act(key + " pause", ready ? "pause" : "resume", id), { ariaLabel: `${ready ? "Pause" : "Resume"} ${name}` }),
    button(key + " stop", "Stop", stop, { className: "stop", ariaLabel: `Stop ${name}` }),
  ]);
}

function startingCard({ id, name, kind, since, message, error, log }) {
  return card(error ? "error" : "busy", name, error ? "Did not start" : `Starting · ${time(Date.now() - since)}`, [error ? el("p", { className: "wrong", textContent: error }) : line(message)], [
    log && error && button(`log ${id}`, "Messages", async () => {
      const answer = await call("log", { id }).catch(complain);
      if (!answer) return;
      $("logTitle").textContent = `Messages of ${name}`;
      $("logText").textContent = answer.text.replace(/\x1b\[[\d;]*m/g, "") || "None";
      $("logDialog").showModal();
    }, { ariaLabel: `Messages of ${name}` }),
    button(`dismiss ${id}`, error ? "Dismiss" : "Cancel", () => act(`dismiss ${id}`, "dismiss", { id }), { ariaLabel: `${error ? "Dismiss" : "Cancel"} ${name}` }),
  ]);
}

function stoppedCard({ name, type, docker, disk, bytes, used, nodes }) {
  const kind = type === "vm" ? docker ? "Docker" : "Linux" : `${KINDS[type]}, ${count(nodes, "VM")}`;
  return card("off", name, `${kind} · stopped`, [line(el("span", { textContent: `Data on ${short(disk)}`, title: disk }), `, ${size(bytes)} · last started ${time(Date.now() - Date.parse(used))} ago`)], [
    button(`start ${disk}`, "Start", () => act(`start ${disk}`, "start", { disk }), { className: "primary", ariaLabel: `Start ${name}` }),
    button(`forget ${disk}`, "Remove from list", async () => {
      if (await confirmAction(`Remove ${name} from the list?`, `Its data stays in ${disk}. Delete that yourself if you do not need it, or use it again with --disk.`, "Remove")) act(`forget ${disk}`, "forget", { disk });
    }, { ariaLabel: `Remove ${name} from the list` }),
  ]);
}

function snapshotCard({ dir, name, title, docker, bytes, saved, made, works, needs }) {
  const label = name ?? title ?? base(dir);
  return card("snapshot", label, `saved ${time(Date.now() - Date.parse(saved))} ago · ${size(bytes)}`, [line(el("span", { textContent: short(dir), title: dir })),
    works === false && el("p", { className: "wrong", textContent: `Does not work here: it needs ${needs.join(", ")}. Save it again${made.tinydock ? `, or use tinydock ${made.tinydock}` : ""}.` }),
    !docker && line("Plain Linux. Use it with tinydock snapshot restore --exec")],
  [docker && works !== false && button(`copy ${dir}`, "Start a copy", () => act(`copy ${dir}`, "copy", { dir }), { className: "primary", title: "tinydock snapshot restore", ariaLabel: `Start a copy of ${label}` })]);
}

// Takes the new list into the page as it is. A button stays the same element,
// so a click that is under way is not lost, and the focus stays.
function show(parent, wanted) {
  const id = node => node.dataset?.key ?? (node.nodeType === 1 ? node.tagName + (node.ariaLabel ?? node.className) : "#text");
  const old = [...parent.childNodes];
  let at = parent.firstChild;
  for (const node of wanted) {
    const found = old.findIndex(other => id(other) === id(node) && other.nodeName === node.nodeName), same = found < 0 ? undefined : old.splice(found, 1)[0];
    if (!same) { parent.insertBefore(node, at); continue; }
    if (same === at) at = at.nextSibling; else parent.insertBefore(same, at);
    if (node.nodeType === 3) { if (same.data !== node.data) same.data = node.data; continue; }
    for (const { name } of [...same.attributes]) if (!node.hasAttribute(name)) same.removeAttribute(name);
    for (const { name, value } of node.attributes) if (same.getAttribute(name) !== value) same.setAttribute(name, value);
    same.onclick = node.onclick;
    show(same, [...node.childNodes]);
  }
  for (const node of old) node.remove();
}

let state, offline;
function render() {
  if (!state) return;
  const cards = [...state.starting.map(startingCard), ...state.running.map(runningCard), ...state.stopped.map(stoppedCard)];
  show($("machines"), cards);
  $("noMachines").hidden = cards.length > 0;
  $("machineCount").textContent = state.running.length ? `${state.running.length} running` : "";
  show($("snapshots"), state.snapshots.map(snapshotCard));
  $("noSnapshots").hidden = state.snapshots.length > 0;
  $("snapshotCount").textContent = state.snapshots.length || "";
  $("memory").textContent = `${size(state.memory.free)} of ${size(state.memory.total)} memory free on this computer`;
}
let pending;
async function refresh(fresh = false) {
  // A look that began before an action does not show what it did.
  if (pending) { await pending; if (!fresh && !busy.size) return; }
  pending = (async () => {
    try { state = await call("state" + (fresh ? "?fresh" : "")); offline = undefined; } catch (error) { offline = error; }
    $("banner").hidden = !offline;
    $("bannerText").textContent = !offline ? "" : offline.status === 401 ? "This address has no valid key. Use the one that tinydock ui prints."
      : offline.status ? offline.message : "tinydock ui does not run any more. Your machines go on. Start it again with: tinydock ui";
    document.body.classList.toggle("offline", !!offline);
    $("create").disabled = !!offline;
    $("state").textContent = offline ? "Not connected" : "Connected";
    $("state").className = offline ? "offline" : "running";
    render();
  })();
  await pending;
  pending = undefined;
}
$("fresh").onclick = () => refresh(true);
(async () => { for (;;) { if (!document.hidden) await refresh(); await new Promise(resolve => setTimeout(resolve, 1500)); } })();
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

// ---- a new machine ----------------------------------------------------------
const form = $("createForm");
const kind = () => new FormData(form).get("kind");
function update() {
  const many = ["cluster", "k3s"].includes(kind()), keep = $("keep").checked;
  $("nodesField").hidden = !many;
  $("nodes").min = kind() === "k3s" ? 1 : 2;
  $("diskField").hidden = !keep;
  $("disk").placeholder = [state?.disks, ($("name").value || "NAME") + (many ? "" : ".img")].join(state?.separator ?? "/");
  $("keepNote").textContent = keep ? `${kind() === "linux" ? "Its files, settings and installed programs are" : "Docker's containers, images and volumes are"} on a disk image that grows as needed. You can start the machine again here.` : "Everything in it is in memory, and lost when it stops.";
  $("networkList").hidden = $("network").value !== "list";
}
form.oninput = update;
function create() {
  form.reset();
  $("createError").hidden = true;
  $("more").open = false;
  update();
  $("createDialog").showModal();
}
$("create").onclick = create;
$("cancel").onclick = () => $("createDialog").close();
$("first").onclick = () => act("first", "create", { kind: "docker" });
form.onsubmit = async event => {
  event.preventDefault();
  const many = ["cluster", "k3s"].includes(kind()), text = id => $(id).value.trim() || undefined;
  $("submit").disabled = true;
  try {
    if ($("network").value === "list" && !text("networkList")) throw new Error("Enter the addresses that it can reach, or choose Nothing");
    await call("create", { kind: kind(), name: text("name"), keep: $("keep").checked, disk: text("disk"), mem: text("mem"), share: text("share"), jit: $("jit").checked,
      nodes: many ? Number($("nodes").value) : undefined, network: $("network").value === "list" ? text("networkList").replace(/\s*,\s*/g, ",") : $("network").value || undefined });
    $("createDialog").close();
    refresh();
  } catch (error) { $("createError").textContent = error.message; $("createError").hidden = false; }
  finally { $("submit").disabled = false; }
};
