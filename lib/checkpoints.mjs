// Checkpoints from the side of the launcher: closes connections to the VM
// before, and brings its clock, network and published ports up to date after.
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { addDates, compareStates, readState } from "./diff.mjs";
import { closeRelayConnections, reconnect } from "./snapshot/network.mjs";

const clock = "tdio reseed || exit $?; { tdio clock 2>/dev/null || hwclock -s -u; }";
// A connection that the VM closed would otherwise be in its list for a minute,
// and a checkpoint would wait for it. Best set when the VM starts.
export const forgetClosed = "echo 0 > /proc/sys/net/ipv4/tcp_max_tw_buckets";
// When Docker runs, it has read the range for published ports. Connections from
// the VM then take their ports elsewhere, so that they are not in the way.
export const dockerReady = forgetClosed + "; echo 32768 60999 > /proc/sys/net/ipv4/ip_local_port_range";

const NAME = /^[a-z0-9][\w.-]{0,39}$/i;

// dns: resolv.conf for the VM. forwards(): the AutoForward, if there is one.
// Checkpoints can have names. The one without is called "" here.
export function checkpoints({ vm, relay, ip, dns, disk, forwards = () => {} }) {
  let last = Promise.resolve(), broken = false, current; // current: last made or gone back to
  const all = new Map(); // name -> { made, bytes, state }
  const inTurn = step => options => (last = last.catch(() => {}).then(() => {
    if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
    return step(typeof options === "string" ? { name: options } : options ?? {});
  }));

  async function guest(script) {
    const { rc, output } = await vm.run(script);
    if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  }

  function find(name = current) {
    if (name === undefined) throw new Error("there is no checkpoint yet. Make one with tinydock checkpoint before the change");
    if (!all.has(name)) throw new Error(`there is no checkpoint named ${name}. ${all.size ? `There is: ${[...all.keys()].map(one => one || "one without a name").join(", ")}` : "There is none yet"}`);
    return name;
  }
  function stateOf(name) {
    const { state } = all.get(name);
    if (!state) throw new Error("this checkpoint has nothing to compare with. Make a new one with tinydock checkpoint");
    return state;
  }

  return {
    // compare: also keep what diff() needs, which takes half a second or more.
    checkpoint: inTurn(async ({ name = "", compare = false }) => {
      if (name && !NAME.test(name)) throw new Error("a name has letters, digits, dots, dashes and underscores, at most 40");
      if (vm.jobs.size) throw new Error("the VM is still busy, for example with an image. Try again when it is done");
      const begin = performance.now();
      const state = compare ? await readState(vm).catch(() => undefined) : undefined;
      await guest(forgetClosed);
      // Later the VM would wait for these connections, which nobody has any more.
      const reopen = await relay?.closeConnections();
      try {
        if (relay) await closeRelayConnections(vm, 700);
        // Beside the disk, where there is room for what it holds.
        const undo = disk && path.join(disk.overlay ? os.tmpdir() : path.dirname(disk.path), `.tinydock-undo-${randomUUID()}`);
        const { bytes } = await vm.checkpoint(name, undo);
        all.delete(name); // the newest is the last of the list
        all.set(name, { made: Date.now(), bytes, state });
        current = name;
        return { ms: Math.round(performance.now() - begin), bytes, ...(name && { checkpoint: name }) };
      } finally {
        await reopen?.();
        await forwards()?.rewatch();
      }
    }),
    // What there is. drop: the name of one to forget.
    list: inTurn(async ({ drop }) => {
      if (drop !== undefined) {
        await vm.forget(find(drop));
        all.delete(drop);
        if (current === drop) current = [...all.keys()].at(-1);
      }
      return { checkpoints: [...all].map(([name, { made, bytes }]) => ({ name, made: new Date(made).toISOString(), bytes, current: name === current })) };
    }),
    // From a checkpoint to how the VM is now, or to another checkpoint.
    diff: inTurn(async ({ name, to }) => {
      const before = stateOf(find(name));
      if (to !== undefined) return compareStates(before, stateOf(find(to)));
      return addDates(vm, before, compareStates(before, await readState(vm)));
    }),
    reset: inTurn(async ({ name: wanted }) => {
      if (broken) throw new Error("an earlier reset failed. Start the VM again");
      const name = find(wanted), begin = performance.now();
      broken = true;
      relay?.forgetIP(ip);
      const result = await vm.revert(name);
      await guest(clock + (relay ? " || exit $?\n" + reconnect(ip, process.env, dns) : ""));
      await relay?.waitForIP(ip);
      await relay?.afterReset?.(vm);
      await forwards()?.rewatch();
      broken = false;
      current = name;
      return { ms: Math.round(performance.now() - begin), ...result, ...(name && { checkpoint: name }) };
    }),
  };
}
