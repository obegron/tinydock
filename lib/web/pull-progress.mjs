// Fold docker-pull JSON events into one overall progress summary. Docker
// reports per layer, in any order, so the last event alone says little.
// Fast pull downloads on the host and then runs `docker load` in the VM,
// which reports every layer as Extracting without byte counts.
const stage = {
  "Pulling fs layer": 0, Waiting: 0,
  Downloading: 1,
  "Verifying Checksum": 2, "Download complete": 2,
  Extracting: 3,
  "Pull complete": 4, "Already exists": 4,
};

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
      const layer = this.#layers.get(event.id) ?? { step: 0, current: 0, total: 0, extract: null };
      if (step >= layer.step || step === 1) layer.step = Math.max(layer.step, step);
      const detail = event.progressDetail;
      if (step === 1 && Number.isFinite(detail?.total) && detail.total > 0) {
        layer.total = detail.total;
        layer.current = Math.min(detail.current ?? 0, detail.total);
      }
      if (step === 2 && layer.total) layer.current = layer.total;
      if (step === 3 && Number.isFinite(detail?.total) && detail.total > 0) {
        layer.extract = { current: Math.min(detail.current ?? 0, detail.total), total: detail.total };
      }
      this.#layers.set(event.id, layer);
    } else if (event.status?.startsWith("Status: ")) {
      this.#note = event.status.slice(8);
    }
    return this.summary().phase !== before;
  }

  summary() {
    const layers = [...this.#layers.values()];
    const count = layers.length;
    const at = n => layers.filter(l => l.step >= n).length;
    const current = layers.reduce((s, l) => s + l.current, 0);
    const total = layers.reduce((s, l) => s + l.total, 0);
    if (!count) return { phase: "resolving", text: this.#note, fraction: null, layers: 0 };
    if (at(4) === count) {
      // Fast pull sends Pull complete before the final Status line.
      const text = this.#note.startsWith("Resolving") ? `Pulled ${count} layer${count === 1 ? "" : "s"}` : this.#note;
      return { phase: "done", text, fraction: 1, layers: count, done: count };
    }
    if (at(2) < count) {
      // Layers without a reported size yet count as zero bytes, so use the
      // layer count until every downloading layer has announced its size.
      const sized = layers.every(l => l.step >= 2 || l.total);
      this.#shown = Math.max(this.#shown, sized && total ? current / total : at(2) / count);
      return {
        phase: "downloading", layers: count, done: at(2), current, total,
        fraction: this.#shown,
        text: `Downloading ${at(2)} of ${count} layers` + (total ? ` · ${mib(current)} of ${mib(total)}` : ""),
      };
    }
    const extracting = layers.filter(l => l.extract);
    if (extracting.length) {
      const c = extracting.reduce((s, l) => s + l.extract.current, 0);
      const t = extracting.reduce((s, l) => s + l.extract.total, 0);
      return { phase: "extracting", layers: count, done: at(4), fraction: t ? c / t : at(4) / count,
        text: `Extracting ${at(4)} of ${count} layers` };
    }
    if (at(3) === count) {
      return { phase: "importing", layers: count, done: at(4), fraction: null, current, total,
        text: `Importing ${count} layer${count === 1 ? "" : "s"} into the VM` + (total ? ` (${mib(total)})` : "") };
    }
    return { phase: "downloaded", layers: count, done: at(2), fraction: 1, current, total,
      text: `Downloaded ${count} layers` + (total ? ` · ${mib(total)}` : "") };
  }
}

function mib(n) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`;
}
