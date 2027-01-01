// Checkpoints from the side of the launcher: closes connections to the VM
// before, and brings its clock, network and published ports up to date after.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { commitReset, newRecord } from "./disk-reset.mjs";
import { addDates, compareStates, readState } from "./diff.mjs";
import { announce, closeRelayConnections, reconnect } from "./snapshot/network.mjs";

const clock = "tdio reseed || exit $?; { tdio clock 2>/dev/null || hwclock -s -u; }";
// When Docker runs, it has read the range for published ports. Connections from
// the VM then take their ports elsewhere, so that they are not in the way.
export const dockerReady = "echo 32768 60999 > /proc/sys/net/ipv4/ip_local_port_range";

const NAME = /^[a-z0-9][\w.-]{0,39}$/i;

// One VM: { vm, ip, disk, forwards }. dns: resolv.conf for it. forwards(): the
// AutoForward, if there is one. A cluster: members() gives such objects, with the
// number of each VM, and forwards is the AutoForward itself. target: runs a script
// in all of them (relay.afterReset). quiet(): ends connections that this computer
// keeps to the VMs. after(): when they have gone back.
// Checkpoints can have names. The one without is called "" here.
export function checkpoints({ vm, relay, ip, dns, disk, forwards = () => {}, members, target = vm, quiet = () => {}, after = () => {} }) {
  let last = Promise.resolve(), broken = false, current; // current: last made or gone back to
  const alone = !members;
  members ??= () => [{ vm, ip, disk, get forwards() { return forwards(); } }];
  // name -> { id, vms, made, bytes, states }. The VMs know it by its id. So the
  // old one with a name stays whole until all VMs have the new one.
  const all = new Map();
  const inTurn = step => options => (last = last.catch(() => {}).then(() => {
    if (members().some(({ vm }) => vm.paused)) throw new Error(`the ${alone ? "VM is" : "VMs are"} paused. Continue with tinydock resume`);
    return step(typeof options === "string" ? { name: options } : options ?? {});
  }));
  // All at once. Waits for all of them, also when one fails.
  async function each(list, step) {
    const results = await Promise.allSettled(list.map(async (one, i) => {
      try { return await step(one, i); } catch (error) { throw alone ? error : new Error(`VM ${one.number}: ${error.message}`, { cause: error }); }
    }));
    const failed = results.find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
    return results.map(({ value }) => value);
  }

  async function guest(vm, script) {
    const { rc, output } = await vm.run(script);
    if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  }

  // A cluster can get another VM, or shut one down. The rest alone cannot go back.
  const usable = ({ vms }) => { const now = members(); return vms.length === now.length && now.every(({ vm }, i) => vms[i] === vm); };
  const drop = async name => {
    const { id, vms } = all.get(name);
    all.delete(name);
    if (current === name) current = [...all.keys()].at(-1);
    await Promise.all(vms.map(vm => vm.forget(id).catch(() => {})));
  };
  function find(name = current) {
    if (name === undefined) throw new Error("there is no checkpoint yet. Make one with tinydock checkpoint before the change");
    if (!all.has(name)) throw new Error(`there is no checkpoint named ${name}. ${all.size ? `There is: ${[...all.keys()].map(one => one || "one without a name").join(", ")}` : "There is none yet"}`);
    if (!usable(all.get(name))) throw new Error(`the cluster has other VMs now than at the checkpoint${name && ` ${name}`}, so it cannot go back to it. Make a new one with tinydock checkpoint`);
    return name;
  }
  function statesOf(name) {
    const { states } = all.get(name);
    if (!states) throw new Error("this checkpoint has nothing to compare with. Make a new one with tinydock checkpoint");
    return states;
  }
  const compared = results => alone ? results[0] : { vms: results.map((result, i) => ({ vm: members()[i].number, ...result })) };

  return {
    // compare: also keep what diff() needs, which takes half a second or more.
    checkpoint: inTurn(async ({ name = "", compare = false }) => {
      if (name && !NAME.test(name)) throw new Error("a name has letters, digits, dots, dashes and underscores, at most 40");
      const now = members();
      if (now.some(({ vm }) => vm.jobs.size)) throw new Error(`${alone ? "the VM is" : "the VMs are"} still busy, for example with an image. Try again when it is done`);
      const begin = performance.now(), id = randomUUID(), vms = now.map(({ vm }) => vm);
      for (const [name, one] of all) if (!usable(one)) await drop(name);
      const states = compare ? await each(now, ({ vm }) => readState(vm)).catch(() => undefined) : undefined;
      const open = await relay?.requests?.close();
      let reopen;
      try {
        // Later the VM would wait for these connections, which nobody has any more.
        reopen = await relay?.closeConnections();
        await quiet();
        if (relay) await each(now, ({ vm }) => closeRelayConnections(vm, 700));
        let bytes;
        try {
          bytes = (await each(now, async ({ vm, disk }) => {
            // Beside the disk, where there is room for what it holds.
            const undo = disk && path.join(disk.overlay ? os.tmpdir() : path.dirname(disk.path), `.tinydock-undo-${randomUUID()}`);
            return vm.checkpoint(id, undo, { hold: !alone });
          })).reduce((sum, { bytes }) => sum + bytes, 0);
        } catch (error) {
          await Promise.all(vms.map(vm => vm.forget(id).catch(() => {})));
          throw error;
        } finally {
          if (!alone) await Promise.all(vms.map(vm => vm.release().catch(() => {})));
        }
        if (all.has(name)) await drop(name); // the newest is the last of the list
        all.set(name, { id, vms, made: Date.now(), clockOffset: vms[0].clockOffset ?? 0, bytes, states });
        current = name;
        return { ms: Math.round(performance.now() - begin), bytes, ...(name && { checkpoint: name }) };
      } finally {
        try { await reopen?.(); } finally { open?.(); }
        await each(now, ({ forwards }) => forwards?.rewatch());
      }
    }),
    // What there is. drop: the name of one to forget.
    list: inTurn(async ({ drop: gone }) => {
      if (gone !== undefined) await drop(find(gone));
      return { checkpoints: [...all].filter(([, one]) => usable(one)).map(([name, { made, bytes }]) => ({ name, made: new Date(made).toISOString(), bytes, current: name === current })) };
    }),
    // From a checkpoint to how the VM is now, or to another checkpoint.
    diff: inTurn(async ({ name, to }) => {
      const before = statesOf(find(name));
      if (to !== undefined) { const after = statesOf(find(to)); return compared(before.map((state, i) => compareStates(state, after[i]))); }
      return compared(await each(members(), async ({ vm }, i) => addDates(vm, before[i], compareStates(before[i], await readState(vm)))));
    }),
    // clock: it shows the time of the checkpoint again. Else it goes on.
    reset: inTurn(async ({ name: wanted, clock: back }) => {
      if (broken) throw new Error(`an earlier reset failed. Start the ${alone ? "VM" : "cluster"} again`);
      const name = find(wanted), begin = performance.now(), now = members(), { id, made, clockOffset } = all.get(name);
      const open = await relay?.requests?.close();
      let results;
      // Disks that the VMs write to. Several of them share one decision.
      const disks = now.filter(({ disk }) => disk && !disk.overlay), record = disks.length > 1 ? newRecord(path.dirname(disks[0].disk.path)) : undefined;
      const end = async cause => {
        const error = new Error(`the reset failed, which ends the ${alone ? "VM" : "cluster"}: ${cause.message}`, { cause });
        await Promise.all(now.map(({ vm }) => vm.fail?.(error)));
        return error;
      };
      try {
        try { await each(disks, ({ vm }) => vm.prepareReset(id, record)); } catch (cause) {
          try { await each(disks, ({ vm }) => vm.cancelReset()); } catch (error) { broken = true; throw await end(error); }
          throw new Error(`the reset did not begin, and the ${alone ? "VM runs" : "VMs run"} on as before: ${cause.message}`, { cause });
        }
        broken = true;
        for (const { ip } of now) relay?.forgetIP(ip);
        try {
          // First all leave the network. A packet from now would be wrong in a VM that has gone back.
          if (!alone) await each(now, ({ vm }) => vm.leave(10000));
          if (record) commitReset(record);
          results = await each(now, ({ vm }) => vm.revert(id));
        } catch (cause) { throw await end(cause); }
        // No disk waits for it any more.
        if (record) try { fs.rmSync(record, { force: true }); } catch {}
        if (back) await each(now, ({ vm }) => vm.setClock(clockOffset + made - Date.now()));
        await each(now, async ({ vm, ip }) => {
          await guest(vm, clock + (relay ? " || exit $?\n" + (alone ? reconnect(ip, process.env, dns) : `(${announce(ip)}\nexit 1)`) : ""));
          await relay?.waitForIP(ip);
        });
        await relay?.afterReset?.(target);
        await each(now, ({ forwards }) => forwards?.rewatch());
        await after();
      } finally { open?.(); }
      broken = false;
      current = name;
      const sum = key => results.reduce((sum, result) => sum + (result?.[key] ?? 0), 0);
      return { ms: Math.round(performance.now() - begin), changed: sum("changed"), disk: sum("disk"), ...(name && { checkpoint: name }) };
    }),
  };
}
