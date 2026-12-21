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
// virtio-blk needs both a guest image and an emulator build that support
// it. An explicit --disk-driver virtio fails on older builds. The default
// falls back to NBD there and returns a note to print.
export function chooseDiskDriver(requested, distDir, bochsDir) {
  const missing = [];
  if (!/\bvirtio_blk:\s*1,/.test(fs.readFileSync(path.join(distDir, "tinydock.cfg"), "utf8")))
    missing.push("guest image built with virtio-blk support");
  if (!fs.readFileSync(path.join(bochsDir, "bochs.js"), "utf8").includes("_td_block_abi"))
    missing.push("tinydock-bochs build with virtio-blk support");
  if (requested === "nbd") return { virtio: false };
  if (!missing.length) return { virtio: true };
  if (requested === "virtio") throw new Error(`virtio requires a ${missing[0]}`);
  return { virtio: false, note: `using the NBD disk driver: virtio-blk needs a ${missing.join(" and a ")}` };
}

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

// Synchronous requests run in order on the emulator worker. The launcher
// owns the descriptor. Guest offsets are limited to the advertised capacity.
export function diskIO({ fd, size }, op, offset, length, body) {
  if (op === "flush") {
    fs.fsyncSync(fd);
    return Buffer.alloc(0);
  }
  if (op !== "read" && op !== "write") throw new Error("bad disk op");
  // Linux nbd permits at most 65536 sectors per request.
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length <= 0 || length > 65536 * 512 ||
      offset > size - length) throw new Error("invalid disk range");
  const read = op === "read";
  const buffer = read ? body ?? Buffer.alloc(length) : body;
  if (buffer?.length !== length) throw new Error(`disk ${op}: got ${buffer?.length} of ${length}`);
  let done = 0;
  while (done < length) {
    const n = read
      ? fs.readSync(fd, buffer, done, length - done, offset + done)
      : fs.writeSync(fd, buffer, done, length - done, offset + done);
    // Sparse holes read as zeros. EOF here means the image was truncated.
    if (!n) throw new Error(`short disk ${op}`);
    done += n;
  }
  return read ? buffer : Buffer.alloc(0);
}
