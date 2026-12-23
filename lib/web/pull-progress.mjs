// Fold docker-pull JSON events into one overall progress summary. Docker
// reports per layer, in any order, so the last event alone says little.
// Fast pull downloads all layers on the host before the VM extracts them.
const stage = {
  "Pulling fs layer": 0, Waiting: 0,
  Downloading: 1,
  "Verifying Checksum": 2, "Download complete": 2,
  Extracting: 3,
  "Pull complete": 4, "Already exists": 4,
};
const zero = () => ({ current: 0, total: 0 });

export class PullProgress {
  #layers = new Map();
  #note = "Resolving image";
  #shown = 0; // the bar never moves backwards while totals are still growing

  // Returns true when the overall phase changed, so callers can report
  // phase changes at once and throttle byte updates.
  update(event) {
    const before = this.summary().phase;
    const step = stage[event.status];
    if (event.id && step !== undefined) {
      const layer = this.#layers.get(event.id) ?? { step: 0, download: zero(), extract: zero() };
      layer.step = Math.max(layer.step, step);
      const { current = 0, total } = event.progressDetail ?? {};
      const part = { 1: layer.download, 3: layer.extract }[step];
      if (part && Number.isFinite(total) && total > 0) Object.assign(part, { current: Math.min(current, total), total });
      if (step >= 2) layer.download.current = layer.download.total;
      this.#layers.set(event.id, layer);
    } else if (event.status?.startsWith("Status: ")) {
      this.#note = event.status.slice(8);
    } else if (event.status?.startsWith("tinydock: host pull failed")) {
      // The VM starts over with its own pull.
      this.#layers.clear();
      this.#shown = 0;
      this.#note = "Pulling inside the VM";
    }
    return this.summary().phase !== before;
  }

  // One entry per layer: what it is doing and how far it is.
  layers() {
    return [...this.#layers].map(([id, l]) => {
      const part = { 1: l.download, 3: l.extract }[l.step];
      // The size is known before the VM starts with the layer.
      const waiting = l.step === 3 && l.extract.total && !l.extract.current;
      return { id, size: size(l) || l.download.total,
        state: ["waiting", "downloading", "downloaded", waiting ? "downloaded" : "extracting", "done"][l.step],
        fraction: part?.total && !waiting ? part.current / part.total : null };
    });
  }

  summary() {
    const layers = [...this.#layers.values()];
    const count = layers.length;
    const at = n => layers.filter(l => l.step >= n).length;
    const { current, total } = sum(layers.map(l => l.download));
    if (!count) return { phase: "resolving", text: this.#note, fraction: null, layers: 0 };
    if (at(4) === count) {
      // Fast pull sends Pull complete before the final Status line.
      const text = this.#note.startsWith("Resolving") ? `Pulled ${count} layer${count === 1 ? "" : "s"}` : this.#note;
      return { phase: "done", text, fraction: 1, layers: count, done: count };
    }
    if (at(2) < count) {
      // Layers without a reported size yet count as zero bytes, so use the
      // layer count until every downloading layer has announced its size.
      const sized = layers.every(l => l.step >= 2 || l.download.total);
      this.#shown = Math.max(this.#shown, sized && total ? current / total : at(2) / count);
      return {
        phase: "downloading", layers: count, done: at(2), current, total,
        fraction: this.#shown,
        text: `Downloading ${at(2)} of ${count} layers` + (total ? ` · ${mib(current)} of ${mib(total)}` : ""),
      };
    }
    const plural = `${count} layer${count === 1 ? "" : "s"}`;
    if (at(3)) {
      if (!layers.some(l => l.extract.total)) {
        return { phase: "importing", layers: count, done: at(4), fraction: null, current, total,
          text: `Extracting ${plural}` + (total ? ` (${mib(total)})` : "") };
      }
      // Layers not started yet count with the size known from an earlier step.
      const x = sum(layers.map(l => ({ total: size(l), current: l.step === 4 ? size(l) : l.extract.current })));
      return { phase: "extracting", layers: count, done: at(4), ...x, fraction: x.current / x.total,
        text: `Extracting layer ${Math.min(count, at(4) + 1)} of ${count} · ${mib(x.current)} of ${mib(x.total)}` };
    }
    return { phase: "downloaded", layers: count, done: at(2), fraction: 1, current, total,
      text: `Downloaded ${count} layers` + (total ? ` · ${mib(total)}` : "") };
  }
}

const sum = parts => parts.reduce((s, p) => ({ current: s.current + p.current, total: s.total + p.total }), zero());
// Uncompressed when known, which is what extraction counts in.
const size = l => l.extract.total || l.download.total;
function mib(n) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`;
}
