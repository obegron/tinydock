// Runs Bochs in td_run() slices on the event loop. A halted CPU still needs
// slices for the PIT and device timers. Builds that report how long the guest
// stays idle (td_idle_usec) sleep until the next timer event. Older builds back
// off from 1 to 5 ms. Incoming I/O ends the sleep early.
export function bochsScheduler(run, halt, idleUsec) {
  let stopped = false, started = false, idle, next, halted = false;

  function delay() {
    const usec = idleUsec?.();
    if (usec !== undefined) return Math.min(Math.ceil(usec / 1000), 50);
    const ms = halted ? 5 : 1;
    halted = true;
    return ms;
  }

  function tick() {
    idle = next = undefined;
    if (stopped) return;
    const result = run();
    if (result < 0) {
      stopped = true;
      halt();
    } else if (result === 1) {
      const ms = delay();
      if (ms > 0) idle = setTimeout(tick, ms);
      else next = setImmediate(tick);
    } else {
      halted = false;
      next = setImmediate(tick);
    }
  }

  function wake() {
    halted = false;
    if (!idle || stopped) return;
    clearTimeout(idle);
    idle = undefined;
    // Never re-enter the emulator from an input callback.
    next = setImmediate(tick);
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      tick();
    },
    wake,
    stop() {
      stopped = true;
      clearTimeout(idle);
      clearImmediate(next);
      idle = next = undefined;
    },
    // Go on after stop(), for a checkpoint.
    resume() {
      if (!started || !stopped) return;
      stopped = halted = false;
      tick();
    },
  };
}
