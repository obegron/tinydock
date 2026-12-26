// Plain Linux with a disk keeps its whole system there: installed programs,
// settings and home folders. The system of the VM image stays as it is, and
// each folder gets a writable layer on the disk above it (overlayfs).
const FOLDERS = "etc home opt root srv var bin sbin lib usr";

// What the VM writes at each start comes from this start. The console's shell
// is in the folder below the layer, and later ones begin there too.
const script = `set -e
base=/mnt/data/.tinydock/system
mkdir -p $base; chmod 700 /mnt/data/.tinydock
rm -f $base/etc/up/resolv.conf $base/etc/up/hostname
for d in ${FOLDERS}; do
  [ -d /$d ] || continue
  [ -d $base/$d/work ] || { mkdir -p $base/$d/up $base/$d/work; chmod "$(stat -c %a /$d)" $base/$d/up; }
  mount -t overlay -o noatime,lowerdir=/$d,upperdir=$base/$d/up,workdir=$base/$d/work overlay /$d
done
echo 'cd "$PWD" 2>/dev/null || cd' > /etc/profile.d/tinydock-folder.sh`;

export async function keepSystem(vm) {
  const { rc, output } = await vm.run(script);
  if (rc !== 0) throw new Error(`cannot keep the system on the disk: ${output.trim()}`);
  vm.write(Buffer.from("cd\r"));
}
