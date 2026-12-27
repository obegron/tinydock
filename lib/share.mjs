// Host side of `tdio share`: the guest's FUSE filesystem at /mnt/host sends
// one request per operation (share?op=…&path=…); we perform it on the --share
// directory. Paths never leave that directory: lookups resolve symlinks of
// the parent directories and must stay inside the share root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Windows has no permission to run a file, so containers could not run scripts
// from the shared folder. Every file gets it, as in WSL.
const executable = process.platform === "win32" ? 0o111 : 0;
const ERRNO = os.constants.errno;

function status(code, payload) {
  const head = Buffer.alloc(4);
  head.writeInt32LE(code);
  return payload ? Buffer.concat([head, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)]) : head;
}

const statLine = (st) =>
  `${(st.mode | executable).toString(8)} ${st.size} ${Math.floor(st.mtimeMs / 1000)} ${Math.round((st.mtimeMs % 1000) * 1e6)} ` +
  `${Math.floor(st.atimeMs / 1000)} ${Math.floor(st.ctimeMs / 1000)} ${st.nlink}`;

// Each read and write opens the file again, but its mode only counts when a program
// opens it. Git, for example, makes a file read-only and then writes to it.
function openOpened(file, flags) {
  try { return fs.openSync(file, flags); } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    const { mode, uid } = fs.statSync(file);
    if (process.getuid && process.getuid() !== uid) throw error;
    fs.chmodSync(file, (mode & 0o7777) | 0o600);
    try { return fs.openSync(file, flags); } finally { fs.chmodSync(file, mode & 0o7777); }
  }
}

export class Share {
  constructor(dir) {
    this.root = fs.realpathSync(dir);
  }

  // Guest path ("/a/b") -> host path, refusing anything outside the root.
  resolve(p) {
    const rel = path.posix.normalize("/" + (p || "")).slice(1);
    if (!rel) return this.root;
    const parent = fs.realpathSync(path.join(this.root, path.dirname(rel)));
    if (parent !== this.root && !parent.startsWith(this.root + path.sep)) throw Object.assign(new Error("outside share"), { code: "EACCES" });
    return path.join(parent, path.basename(rel));
  }

  handle(q, body) {
    try {
      return this.op(q.get("op"), q, body);
    } catch (e) {
      return status(-(ERRNO[e.code] || ERRNO.EIO));
    }
  }

  op(op, q, body) {
    const p = this.resolve(q.get("path"));
    const num = (k) => Number(q.get(k));
    switch (op) {
      case "getattr":
        return status(0, statLine(fs.lstatSync(p)) + "\n");
      case "readdir": {
        let out = "";
        for (const name of fs.readdirSync(p)) {
          let st;
          try { st = fs.lstatSync(path.join(p, name)); } catch { continue; }
          out += `${encodeURIComponent(name)} ${statLine(st)}\n`;
        }
        return status(0, out);
      }
      case "readlink":
        return status(0, fs.readlinkSync(p));
      case "open":
        fs.accessSync(p, num("flags") === 0 ? fs.constants.R_OK : num("flags") === 1 ? fs.constants.W_OK : fs.constants.R_OK | fs.constants.W_OK);
        if (q.get("trunc")) fs.truncateSync(p, 0);
        return status(0);
      case "read": {
        const len = Math.min(num("len"), 16 << 20);
        const buf = Buffer.alloc(len);
        const fd = openOpened(p, "r");
        try {
          const n = fs.readSync(fd, buf, 0, len, num("off"));
          return status(n, buf.subarray(0, n));
        } finally { fs.closeSync(fd); }
      }
      case "write": {
        const data = body ? Buffer.from(body) : Buffer.alloc(0);
        const fd = openOpened(p, "r+");
        try {
          return status(fs.writeSync(fd, data, 0, data.length, num("off")));
        } finally { fs.closeSync(fd); }
      }
      case "create":
        fs.closeSync(fs.openSync(p, fs.constants.O_CREAT | fs.constants.O_WRONLY | (q.get("trunc") ? fs.constants.O_TRUNC : 0) | (q.get("excl") ? fs.constants.O_EXCL : 0), parseInt(q.get("mode"), 8) || 0o644));
        return status(0);
      case "mkdir":
        fs.mkdirSync(p, parseInt(q.get("mode"), 8) || 0o755);
        return status(0);
      case "chmod":
        fs.chmodSync(p, parseInt(q.get("mode"), 8));
        return status(0);
      case "unlink":
        fs.unlinkSync(p);
        return status(0);
      case "rmdir":
        fs.rmdirSync(p);
        return status(0);
      case "rename":
        fs.renameSync(p, this.resolve(q.get("to")));
        return status(0);
      case "symlink":
        fs.symlinkSync(q.get("target"), p);
        return status(0);
      case "truncate":
        if (q.get("opened")) {
          const fd = openOpened(p, "r+");
          try { fs.ftruncateSync(fd, num("size")); } finally { fs.closeSync(fd); }
        } else fs.truncateSync(p, num("size"));
        return status(0);
      case "utimens": {
        const st = fs.lstatSync(p);
        const t = (k, cur) => { const v = num(k); return v === -2 ? cur : v === -1 ? Date.now() / 1000 : v / 1e9; };
        fs.lutimesSync(p, t("atime", st.atimeMs / 1000), t("mtime", st.mtimeMs / 1000));
        return status(0);
      }
      case "statfs": {
        const s = fs.statfsSync(this.root);
        return status(0, `${s.bsize} ${s.blocks} ${s.bfree} ${s.bavail}\n`);
      }
      default:
        return status(-ERRNO.ENOSYS);
    }
  }
}
