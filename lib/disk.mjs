import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

function parseSize(value) {
  const m = /^(\d+(?:\.\d+)?)(?:([KMGT])(?:i?B)?|B)?$/i.exec(value.trim());
  if (!m) throw new Error(`invalid --disk-size: ${value}`);
  const power = m[2] ? "KMGT".indexOf(m[2].toUpperCase()) + 1 : 0;
  const bytes = Math.floor(Number(m[1]) * 1024 ** power);
  if (!Number.isSafeInteger(bytes) || bytes < 4096) throw new Error(`invalid --disk-size: ${value}`);
  return bytes;
}

// Keep the same descriptor through boot so the worker never reopens a
// replacement file with permission to format it. The launcher owns the fd.
export function prepareDisk(file, requestedSize) {
  const p = path.resolve(file);
  const stat = fs.statSync(p, { throwIfNoEntry: false });
  if (!stat) {
    const size = parseSize(requestedSize);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fd = fs.openSync(p, "wx+", 0o600);
    try {
      fs.ftruncateSync(fd, size);
    } catch (e) {
      fs.closeSync(fd);
      fs.unlinkSync(p);
      throw e;
    }
    return { path: p, fd, size: size - size % 4096, fresh: true };
  }

  if (!stat.isFile()) throw new Error(`${p} is not a regular file`);
  // Older guests format unrecognized disks. Check the ext superblock magic
  // and extents feature before handing them an existing file.
  const fd = fs.openSync(p, "r+");
  try {
    const size = fs.fstatSync(fd).size;
    const sb = Buffer.alloc(1024);
    if (size < 4096 || fs.readSync(fd, sb, 0, sb.length, 1024) !== sb.length ||
        sb.readUInt16LE(0x38) !== 0xef53 || !(sb.readUInt32LE(0x60) & 0x40)) {
      throw new Error(`${p} is not a recognized ext4 image. Use a new path to create a disk.`);
    }
    return { path: p, fd, size: size - size % 4096, fresh: false };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// An exclusive local socket keyed by file identity also covers hard links.
// Linux abstract sockets and Windows named pipes disappear on process exit.
export function lockDisk(disk) {
  const { dev, ino } = fs.fstatSync(disk.fd, { bigint: true });
  const name = `tinydock-${dev}-${ino}`;
  const address = process.platform === "linux" ? `\0${name}`
    : process.platform === "win32" ? `\\\\.\\pipe\\${name}`
    : path.join(os.tmpdir(), name + ".sock");
  const lock = net.createServer((socket) => socket.destroy());
  lock.unref();
  return new Promise((resolve, reject) => {
    lock.once("error", (e) => {
      if (e.code === "EADDRINUSE") reject(new Error(`${disk.path} is already in use by another tinydock instance`));
      else reject(e);
    });
    lock.listen(address, () => resolve(lock));
  });
}
