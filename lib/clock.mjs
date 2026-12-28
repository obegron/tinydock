// The time of day in a VM. The guest asks for it every two minutes and after a
// reset (rootfs/init), so another time stays only if the answer is different.
const UNITS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 7 * 86400000 };
// What `tdio clock` takes begins in 2001. After 2038-01-19 03:14:07, seconds no longer fit into 32 bits.
const FIRST = Date.UTC(2001, 8, 10), LAST = Date.UTC(2100, 0, 1);

// "+3d", "-1h30m", "now", or a time such as "2026-12-28 23:59:50", which is UTC.
// Returns { by } or { to } in milliseconds, or undefined.
export function parseClock(text) {
  if (text === "now") return { to: "now" };
  if (/^[+-](\d+(\.\d+)?[smhdw])+$/.test(text)) {
    const sum = [...text.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)].reduce((all, [, amount, unit]) => all + amount * UNITS[unit], 0);
    return { by: Math.round(text[0] === "-" ? -sum : sum) };
  }
  const [, day, time = "00:00", zone = "Z"] = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?\s?(Z|UTC|[+-]\d\d:\d\d)?$/.exec(text) ?? [];
  if (!day) return;
  const to = Date.parse(`${day}T${time.length === 5 ? time + ":00" : time}${zone === "UTC" ? "Z" : zone}`);
  // Date.parse takes the 31st of February for a day in March.
  if (Number.isNaN(to) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return;
  return { to };
}

// For register(). vms() are all that share one time, and keep is for those that start later.
export function clockAction(vms, keep = () => {}) {
  return async ({ to, by } = {}) => {
    const all = vms(), before = all[0]?.clockOffset ?? 0;
    let offset = before;
    if (to === "now") offset = 0;
    else if (to !== undefined) offset = Number(to) - Date.now();
    else if (by !== undefined) offset = before + Number(by);
    if (!Number.isFinite(offset)) throw new Error("the clock needs a time");
    if (offset !== before || to === "now") {
      const time = Date.now() + offset;
      if (offset && !(time > FIRST && time < LAST)) throw new Error("the clock can be set from 2001 to 2099");
      await Promise.all(all.map(vm => vm.setClock(offset)));
      keep(offset);
    }
    return { time: new Date(Date.now() + offset).toISOString(), offset };
  };
}

// For programs: a Date, a time in ms, or a text as for the command
export function setClock(vms, when) {
  const wanted = when === undefined ? {} : typeof when === "string" ? parseClock(when) : { to: Number(when) };
  if (!wanted || Number.isNaN(wanted.to)) throw new Error(`${when} is not a time. Examples: a Date, "2026-12-31 23:59:50", "+3d", "now"`);
  return clockAction(() => vms)(wanted);
}
