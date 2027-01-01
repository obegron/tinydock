// A folder of this computer at /mnt/host, also in a VM that runs already. The
// guest asks for each file operation, so only its mount is missing (rootfs/tdio.c).
import fs from "node:fs";
import path from "node:path";

// mountpoint fails when nobody answers for the folder any more.
const ON = `mountpoint -q /mnt/host && exit 0
! grep -q " /mnt/host " /proc/mounts || umount -l /mnt/host
mkdir -p /mnt/host
setsid tdio share /mnt/host </dev/null >/dev/null 2>>/var/log/tdio.log &
i=0; while ! mountpoint -q /mnt/host && [ $i -lt 100 ]; do usleep 100000; i=$((i+1)); done
mountpoint -q /mnt/host || { echo "it does not appear in the VM"; exit 1; }`;
const OFF = 'grep -q " /mnt/host " /proc/mounts || exit 0; umount -l /mnt/host';

// After tinydock reset, the mount is as it was at the checkpoint.
export async function mountShared(vm) {
  const { rc, output } = await vm.run(vm.shareDir ? ON : OFF);
  if (rc !== 0) throw new Error(`cannot ${vm.shareDir ? "share the folder" : "take the folder away"}: ${output.trim()}`);
}

// For register(). dir: a full path, or off: "1".
export function shareAction(vms, changed = () => {}) {
  return async ({ dir, off }) => {
    const all = vms(), before = all[0]?.shareDir ?? undefined;
    if (all.some(vm => vm.paused)) throw new Error("the VM is paused. Continue with tinydock resume");
    if (off) dir = undefined;
    else if (dir === undefined) return { shareDir: before };
    else if (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} is not a folder`);
    else if (before && before !== dir) throw new Error(`it shares ${before} already, and containers can use that. Take it away first: tinydock share --off`);
    if (before !== dir) {
      try {
        await Promise.all(all.map(async vm => { await vm.setShare(dir); await mountShared(vm); }));
      } catch (error) {
        if (dir) await Promise.all(all.map(vm => vm.setShare(undefined).then(() => mountShared(vm)).catch(() => {})));
        throw error;
      }
      changed(dir);
    } else if (dir) await Promise.all(all.map(mountShared)); // repairs it
    return { shareDir: dir };
  };
}
