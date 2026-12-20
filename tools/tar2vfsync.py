#!/usr/bin/env python3
"""Convert a root filesystem tarball (e.g. `docker export`) into the TinyEMU
network 9p filesystem layout that tinydock-bochs's fs_net serves (the format
of TinyEMU's build_filelist):

    <out>/head               version, RootID, sizes
    <out>/files/<16 hex>     one file per regular file, plus the file list

Reading the tar directly keeps uid/gid, setuid bits and device nodes without
needing root to extract it.
"""
import argparse
import os
import shutil
import stat
import sys
import tarfile

FS_BLOCK_SIZE = 4096


class Node:
    __slots__ = ("name", "member", "children")

    def __init__(self, name, member=None):
        self.name = name
        self.member = member
        self.children = {}


def quote(s):
    """Same escaping rules as build_filelist's print_str()."""
    if all(" " < c <= "~" for c in s):
        return s
    out = ['"']
    for b in s.encode("utf-8", "surrogateescape"):
        if b < 0x20 or b == 0x7F:
            out.append("\\x%02x" % b)
        elif b in (0x5C, 0x22):
            out.append("\\" + chr(b))
        else:
            out.append(chr(b) if b < 0x80 else bytes([b]).decode("latin-1"))
    out.append('"')
    return "".join(out)


def align(n):
    return (n + FS_BLOCK_SIZE - 1) // FS_BLOCK_SIZE * FS_BLOCK_SIZE


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("tar", help="input rootfs tarball")
    ap.add_argument("out", help="output directory (replaced)")
    ap.add_argument("--extra-mb", type=int, default=2048,
                    help="writable headroom above the image size, in MiB (FSMaxSize)")
    args = ap.parse_args()

    root = Node("")
    tf = tarfile.open(args.tar)
    members = tf.getmembers()
    for m in members:
        path = m.name.removeprefix("./").strip("/")
        if not path:
            root.member = m
            continue
        node = root
        parts = path.split("/")
        for p in parts[:-1]:
            node = node.children.setdefault(p, Node(p))
        leaf = node.children.setdefault(parts[-1], Node(parts[-1]))
        leaf.member = m

    if os.path.isdir(args.out):
        shutil.rmtree(args.out)
    files_dir = os.path.join(args.out, "files")
    os.makedirs(files_dir)

    next_id = 1
    root_id = next_id
    next_id += 1
    fs_size = 0
    lines = ["Version: 1", "Revision: 1", ""]

    def emit(node):
        nonlocal next_id, fs_size
        for name in sorted(node.children):
            child = node.children[name]
            m = child.member
            if m is None:  # implicit directory
                mode, uid, gid, mtime = stat.S_IFDIR | 0o755, 0, 0, 0
            else:
                uid, gid, mtime = m.uid, m.gid, int(m.mtime)
                perm = m.mode & 0o7777
                if m.isdir():
                    mode = stat.S_IFDIR | perm
                elif m.issym():
                    mode = stat.S_IFLNK | 0o777
                elif m.ischr():
                    mode = stat.S_IFCHR | perm
                elif m.isblk():
                    mode = stat.S_IFBLK | perm
                elif m.isfifo():
                    mode = stat.S_IFIFO | perm
                elif m.isfile() or m.islnk():
                    mode = stat.S_IFREG | perm
                else:
                    print(f"skipping {m.name}: unsupported type", file=sys.stderr)
                    continue

            line = "%06o %u %u" % (mode, uid, gid)
            if stat.S_ISCHR(mode) or stat.S_ISBLK(mode):
                line += " %u %u" % (m.devmajor, m.devminor)
            data = None
            if stat.S_ISREG(mode):
                f = tf.extractfile(m)  # follows hard links
                data = f.read() if f else b""
                line += " %u" % len(data)
            line += " %u %s" % (mtime, quote(name))
            if stat.S_ISLNK(mode):
                line += " " + quote(m.linkname)
            elif data:
                fid = next_id
                next_id += 1
                line += " %x" % fid
                with open(os.path.join(files_dir, "%016x" % fid), "wb") as fo:
                    fo.write(data)
                fs_size += align(len(data))
            lines.append(line)
            if stat.S_ISDIR(mode):
                emit(child)
                lines.append(".")

    emit(root)
    lines.append(".")
    filelist = ("\n".join(lines) + "\n").encode("utf-8", "surrogateescape")
    with open(os.path.join(files_dir, "%016x" % root_id), "wb") as fo:
        fo.write(filelist)
    fs_size += align(len(filelist))

    max_size = fs_size + (args.extra_mb << 20)
    with open(os.path.join(args.out, "head"), "w") as fo:
        fo.write("Version: 1\nRevision: 1\n")
        fo.write("NextFileID: %x\n" % next_id)
        fo.write("FSFileCount: %u\n" % (next_id - 1))
        fo.write("FSSize: %u\n" % fs_size)
        fo.write("FSMaxSize: %u\n" % max_size)
        fo.write("Key:\n")
        fo.write("RootID: %x\n" % root_id)
    print(f"{args.out}: {next_id - 1} files, {fs_size / 2**20:.1f} MiB")


if __name__ == "__main__":
    main()
