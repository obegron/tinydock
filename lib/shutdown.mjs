// Stops Docker and the other programs in a VM, and has its disk written to the end. Gives what the
// guest said. Rejects if it did not work, also when something still holds the disk open.
const script = `td-shutdown || exit
if grep -q " /mnt/data [^ ]* rw" /proc/mounts; then echo "the disk is still in use"; exit 1; fi`;

export async function shutDownGuest(vm, patience = 120000) {
  const late = Promise.withResolvers(), timer = setTimeout(() => late.reject(new Error("it took too long")), patience);
  try {
    const { rc, output } = await Promise.race([vm.run(script), late.promise]);
    if (rc !== 0) throw new Error(output.trim().split("\n").at(-1) || `td-shutdown ended with ${rc}`);
    return output.trim();
  } finally { clearTimeout(timer); }
}
