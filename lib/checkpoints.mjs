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

// dns: resolv.conf for the VM. forwards(): the AutoForward, if there is one.
export function checkpoints({ vm, relay, ip, dns, disk, forwards = () => {} }) {
  let last = Promise.resolve(), state = "none", kept, marked;
  const inTurn = step => options => (last = last.catch(() => {}).then(() => {
    if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
    return step(options);
  }));

  async function guest(script) {
    const { rc, output } = await vm.run(script);
    if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  }

  return {
    // compare: also keep what diff() needs, which takes half a second or more.
    checkpoint: inTurn(async ({ compare = false } = {}) => {
      if (vm.jobs.size) throw new Error("the VM is still busy, for example with an image. Try again when it is done");
      const begin = performance.now();
      const then = compare ? await readState(vm).catch(() => undefined) : undefined;
      await guest(forgetClosed);
      // Later the VM would wait for these connections, which nobody has any more.
      const reopen = await relay?.closeConnections();
      try {
        if (relay) await closeRelayConnections(vm, 700);
        // Beside the disk, where there is room for what it holds.
        const undo = disk && path.join(disk.overlay ? os.tmpdir() : path.dirname(disk.path), `.tinydock-undo-${randomUUID()}`);
        const { bytes } = await vm.checkpoint(undo);
        state = "saved";
        kept = then;
        marked = undefined;
        return { ms: Math.round(performance.now() - begin), bytes };
      } finally {
        await reopen?.();
        await forwards()?.rewatch();
      }
    }),
    // mark: compare with the VM as it is now from here on. A reset ends that.
    diff: inTurn(async ({ mark = false } = {}) => {
      if (mark) { marked = await readState(vm); return { marked: true }; }
      if (marked) return addDates(vm, marked, compareStates(marked, await readState(vm)));
      if (state !== "saved") throw new Error("there is no checkpoint to compare with. Make one with tinydock checkpoint before the change");
      if (!kept) throw new Error("this checkpoint has nothing to compare with. Make a new one with tinydock checkpoint");
      return addDates(vm, kept, compareStates(kept, await readState(vm)));
    }),
    reset: inTurn(async () => {
      if (state === "none") throw new Error("there is no checkpoint yet");
      if (state === "broken") throw new Error("an earlier reset failed. Start the VM again");
      const begin = performance.now();
      state = "broken";
      marked = undefined;
      relay?.forgetIP(ip);
      const result = await vm.revert().catch(error => {
        // The last checkpoint failed after it had dropped the one before. The VM runs on.
        if (/has no checkpoint/.test(error.message)) state = "none";
        throw error;
      });
      await guest(clock + (relay ? " || exit $?\n" + reconnect(ip, process.env, dns) : ""));
      await relay?.waitForIP(ip);
      await relay?.afterReset?.(vm);
      await forwards()?.rewatch();
      state = "saved";
      return { ms: Math.round(performance.now() - begin), ...result };
    }),
  };
}
