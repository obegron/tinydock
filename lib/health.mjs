// Programs start many times slower in the emulated PC, so a health check made
// for a real one can give up while a database still creates its files. Docker
// ignores failures in the start period, and a success ends it at once.
const minute = 60e9;

// Changes the body of a container create request.
export function allowSlowStart({ Healthcheck: check }) {
  if (!check?.Test?.length || check.Test[0] === "NONE") return;
  check.StartPeriod = Math.max(5 * minute, 10 * (check.StartPeriod || 0));
}
