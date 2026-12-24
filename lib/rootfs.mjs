// The files of the guest's root filesystem. The emulator reads those that the
// guest has not changed from here, not from a copy in its memory. That makes
// VMs and snapshots smaller.
import fs from "node:fs";
import path from "node:path";

const isFile = name => /^[0-9a-f]{16}$/.test(name);

// All are open from the start, so that a running VM does not mind when the image
// is replaced or deleted. Node closes them with the VM's worker.
// base: the URL of the root filesystem. Returns Module.tdReadFile.
export function rootFiles(dir, base) {
  const files = new Map();
  for (const name of fs.readdirSync(path.join(dir, "files"))) {
    if (isFile(name)) files.set(`${base}/files/${name}`, fs.openSync(path.join(dir, "files", name), "r"));
  }
  // Into target, a part of the emulator's memory. An empty one asks if the file
  // can be read. -1: no, or an error.
  return (url, offset, target) => {
    const fd = files.get(url);
    if (fd === undefined) return -1;
    if (!target.length) return 0;
    try { return fs.readSync(fd, target, 0, target.length, offset); } catch { return -1; }
  };
}

// Changes when a file of the image does. Reading them all takes much longer.
export function imageStamp(distDir) {
  const dir = path.join(distDir, "rootfs/files");
  return ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head"].map(name => path.join(distDir, name))
    .concat(fs.readdirSync(dir).sort().map(name => path.join(dir, name)))
    .map(file => { const s = fs.statSync(file, { bigint: true }); return `${path.basename(file)} ${s.ino} ${s.size} ${s.mtimeNs}`; }).join("\n");
}
