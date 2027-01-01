// Turns a layer into an EROFS image, a read-only file system that the VM
// mounts as it is. Creating the files of a layer one by one takes the VM much
// longer than copying one large file. What the image holds is what Docker's
// overlay2 driver would unpack (Unpack in github.com/moby/go-archive).
// Format: fs/erofs/erofs_fs.h in Linux. No compression, one device.
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { number, refuse, Unsupported } from "./tar-split.mjs";

const BLOCK = 4096, INODE = 64, SUPER = 1024;
const FIRST = SUPER + 128;
const S_IFIFO = 0o10000, S_IFCHR = 0o20000, S_IFDIR = 0o40000, S_IFBLK = 0o60000, S_IFREG = 0o100000, S_IFLNK = 0o120000;
const KIND = { 0: S_IFREG, 7: S_IFREG, 2: S_IFLNK, 3: S_IFCHR, 4: S_IFBLK, 5: S_IFDIR, 6: S_IFIFO };
const FILE_TYPE = new Map([[S_IFREG, 1], [S_IFDIR, 2], [S_IFCHR, 3], [S_IFBLK, 4], [S_IFIFO, 5], [S_IFLNK, 7]]);
const XATTR = [["user.", 1], ["trusted.", 4], ["security.", 6]];
const ACL = { "system.posix_acl_access": 2, "system.posix_acl_default": 3 };
const align = (value, to) => Math.ceil(value / to) * to;

// Paths and names are latin1 strings, one character per byte. They sort like
// the bytes do.
function decimal(records, key, header) {
  const value = records.get(key);
  if (!value?.length) return header();
  const text = value.toString("latin1");
  return /^\d{1,15}$/.test(text) ? Number(text) : refuse(`a strange ${key}`);
}

function modified(records, block) {
  const value = records.get("mtime");
  if (!value?.length) return { seconds: number(block, 136, 12), nanoseconds: 0 };
  const [, sign, seconds, fraction = ""] = /^(-?)(\d{1,15})(?:\.(\d*))?$/.exec(value.toString("latin1")) ?? refuse("a strange mtime");
  // Docker moves times before 1970 to 1970.
  return sign ? { seconds: 0, nanoseconds: 0 } : { seconds: Number(seconds), nanoseconds: Number(fraction.slice(0, 9).padEnd(9, "0")) };
}

function xattrsOf(records) {
  const found = new Map();
  for (const [key, value] of records) {
    if (!key.startsWith("SCHILY.xattr.")) continue;
    const name = key.slice(13);
    if (name.startsWith("trusted.overlay.")) refuse("attributes of overlayfs");
    found.set(name, Buffer.from(value));
  }
  return found;
}

export class LayerImage {
  nodes = [];
  latest = 0;
  root = this.node(S_IFDIR | 0o755);
  problem;

  node(mode) {
    const node = { mode, uid: 0, gid: 0, size: 0, links: 1, rdev: 0, xattrs: new Map(), implied: true };
    if ((mode & 0o170000) === S_IFDIR) node.children = new Map();
    this.nodes.push(node);
    return node;
  }

  // For layerList(). An archive that this cannot handle is not an error: Docker
  // unpacks it.
  add(entry) {
    if (this.problem) return;
    try { this.#add(entry); } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
      this.problem = error.message;
    }
  }

  #find(name) {
    let node = this.root;
    for (const part of name.split("/")) node = node?.children?.get(part);
    return node;
  }

  #folder(name) {
    let node = this.root;
    if (name === ".") return node;
    for (const part of name.split("/")) {
      let next = node.children.get(part);
      if (!next) {
        next = this.node(S_IFDIR | 0o755);
        this.#put(node, part, next);
      }
      if (!next.children) refuse("a path through something that is not a folder");
      node = next;
    }
    return node;
  }

  #put(folder, name, node) {
    if (name.length > 255) refuse("a very long name");
    if (folder.children.has(name)) refuse("the same name twice");
    folder.children.set(name, node);
  }

  #add({ type, name, size, block, link, records, offset }) {
    name = name.replace(/^\/+/, "") || ".";
    if (name === ".." || name.startsWith("../")) refuse("a path outside the layer");
    const uid = decimal(records, "uid", () => number(block, 108, 8)), gid = decimal(records, "gid", () => number(block, 116, 8));
    if (uid > 0xffffffff || gid > 0xffffffff) refuse("a huge owner");
    const time = modified(records, block);
    this.latest = Math.max(this.latest, time.seconds);
    const base = path.posix.basename(name), parent = name === "." ? undefined : this.#folder(path.posix.dirname(name));

    if (base.startsWith(".wh.")) {
      if (base === ".wh..wh..opq") {
        parent.xattrs.set("trusted.overlay.opaque", Buffer.from("y"));
        return;
      }
      if (base.startsWith(".wh..wh.") || base === ".wh.") refuse("files of aufs");
      // A character device 0/0 hides the file of a lower layer.
      this.#put(parent, base.slice(4), Object.assign(this.node(S_IFCHR), { uid, gid }));
      return;
    }

    const target = records.get("linkpath")?.length ? records.get("linkpath") : link;
    const common = { uid, gid, time, implied: false };
    let node;
    if (type === "1") {
      if (!parent) refuse("a root that is not a folder");
      const original = path.posix.normalize("/" + target.toString("latin1")).slice(1);
      node = this.#find(original);
      if (!node || node.children) refuse("a link to a file of another layer");
      node.links++;
      this.#put(parent, base, node);
      // Docker applies the header of the link to the shared file.
      if ((node.mode & 0o170000) !== S_IFLNK) node.mode = (node.mode & 0o170000) | (number(block, 100, 8) & 0o7777);
    } else {
      const kind = KIND[type], mode = kind | (kind === S_IFLNK ? 0o777 : number(block, 100, 8) & 0o7777);
      if (kind === S_IFDIR) {
        node = name === "." ? this.root : this.#folder(name);
        if (!node.implied) refuse("the same name twice");
        node.mode = mode;
      } else {
        if (!parent) refuse("a root that is not a folder");
        node = this.node(mode);
        this.#put(parent, base, node);
        node.size = size;
        node.offset = offset;
        if (kind === S_IFLNK) {
          if (!target.length || target.length >= BLOCK) refuse("a strange symbolic link");
          // A copy, as the original belongs to a large buffer.
          node.content = Buffer.from(target);
          node.size = target.length;
        }
        if (kind === S_IFCHR || kind === S_IFBLK) {
          const major = number(block, 329, 8), minor = number(block, 337, 8);
          if (major > 0xfff || minor > 0xfffff) refuse("a strange device");
          node.rdev = ((minor & 0xff) | (major << 8) | ((minor & ~0xff) << 12)) >>> 0;
        }
      }
    }
    Object.assign(node, common);
    for (const [key, value] of xattrsOf(records)) node.xattrs.set(key, value);
  }

  #xattrs(node) {
    if (!node.xattrs.size) return Buffer.alloc(0);
    const parts = [Buffer.alloc(12)];
    for (const [key, value] of node.xattrs) {
      const [prefix, index] = key in ACL ? [key, ACL[key]] : XATTR.find(([prefix]) => key.startsWith(prefix)) ?? refuse(`the attribute ${key}`);
      const name = Buffer.from(key.slice(prefix.length), "latin1");
      if (name.length > 255 || value.length > 0xffff) refuse("a very long attribute");
      const entry = Buffer.alloc(align(4 + name.length + value.length, 4));
      entry.writeUInt8(name.length, 0);
      entry.writeUInt8(index, 1);
      entry.writeUInt16LE(value.length, 2);
      name.copy(entry, 4);
      value.copy(entry, 4 + name.length);
      parts.push(entry);
    }
    return Buffer.concat(parts);
  }

  // Names in blocks: 12 bytes for each, then the names themselves. Every block
  // but the last is full. The numbers of the files follow in #fill().
  #folderBlocks(node, parent) {
    const names = [[".", node], ["..", parent], ...node.children].sort(([a], [b]) => a < b ? -1 : 1);
    node.blocks = [];
    let block = [], used = 0;
    for (const entry of names) {
      const length = 12 + entry[0].length;
      if (used + length > BLOCK) {
        node.blocks.push(block);
        block = [];
        used = 0;
      }
      block.push(entry);
      used += length;
    }
    node.blocks.push(block);
    node.size = (node.blocks.length - 1) * BLOCK + used;
  }

  #fill(node) {
    const data = Buffer.alloc(node.size);
    for (const [i, entries] of node.blocks.entries()) {
      let at = i * BLOCK, name = entries.length * 12;
      for (const [text, child] of entries) {
        data.writeUInt32LE(child.position / 32, at);
        data.writeUInt16LE(name, at + 8);
        data.writeUInt8(FILE_TYPE.get(child.mode & 0o170000), at + 10);
        data.write(text, i * BLOCK + name, "latin1");
        name += text.length;
        at += 12;
      }
    }
    return data;
  }

  // Writes the image of the layer whose archive is in the file source. Returns
  // what Docker calls the size of the layer, or null if it has to unpack it.
  async write(source, target, signal) {
    if (this.problem) return null;
    // Files of the same folder come together, as they are often read together.
    const order = [this.root];
    this.root.placed = true;
    this.#folderBlocks(this.root, this.root);
    for (let i = 0; i < order.length; i++) {
      for (const child of order[i].children?.values() ?? []) {
        if (child.placed) continue;
        child.placed = true;
        if (child.children) {
          this.#folderBlocks(child, order[i]);
          child.links = 2;
          order[i].links++;
        }
        order.push(child);
      }
    }
    this.root.links++;

    let end = FIRST;
    try { for (const node of order) node.attributes = this.#xattrs(node); } catch (error) {
      if (error instanceof Unsupported) return null;
      throw error;
    }
    for (const node of order) {
      const length = INODE + node.attributes.length, tail = node.size % BLOCK;
      // The end of a file goes next to its inode if both fit in one block.
      node.tail = tail && length + tail <= BLOCK ? tail : 0;
      end = align(end, 32);
      if (node.tail && Math.floor(end / BLOCK) !== Math.floor((end + length + tail - 1) / BLOCK)) end = align(end, BLOCK);
      node.position = end;
      end += length + node.tail;
    }
    const metadata = align(end, BLOCK);
    let next = metadata / BLOCK;
    const stored = order.filter(node => node.size > node.tail);
    // Folders first, then the files in the order of the archive.
    stored.sort((a, b) => (a.children ? -1 : a.offset) - (b.children ? -1 : b.offset));
    for (const node of stored) {
      node.start = next;
      next += Math.ceil((node.size - node.tail) / BLOCK);
    }
    if (next > 0xffffffff) return null;

    const input = fs.openSync(source), output = fs.createWriteStream(target, { signal, highWaterMark: 16 << 20 });
    const failed = once(output, "close");
    failed.catch(() => {});
    const read = (buffer, position) => {
      for (let done = 0; done < buffer.length;) {
        const bytes = fs.readSync(input, buffer, done, buffer.length - done, position + done);
        if (!bytes) throw new Error(`${source} ends early`);
        done += bytes;
      }
      return buffer;
    };
    const content = (node, from, length) => {
      if (node.children) return (node.data ??= this.#fill(node)).subarray(from, from + length);
      if (node.content) return node.content.subarray(from, from + length);
      return read(Buffer.allocUnsafe(length), node.offset + from);
    };
    // Many small writes would take longer than reading the archive.
    let chunk = Buffer.alloc(4 << 20), used = 0, written = 0;
    const flush = async () => {
      signal?.throwIfAborted();
      written += used;
      const more = output.write(chunk.subarray(0, used));
      chunk = Buffer.alloc(4 << 20);
      used = 0;
      if (!more) await Promise.race([once(output, "drain", { signal }), failed]);
    };
    const room = async position => { while (position - written >= chunk.length) { used = chunk.length; await flush(); } };
    const put = async (position, bytes) => {
      for (let done = 0; done < bytes.length;) {
        await room(position + done);
        const at = position + done - written, part = bytes.subarray(done, done + chunk.length - at);
        part.copy(chunk, at);
        used = at + part.length;
        done += part.length;
      }
    };
    try {
      const head = Buffer.alloc(128);
      head.writeUInt32LE(0xe0f5e1e2, 0);
      head.writeUInt32LE(2, 8); // the times are those of the last change
      head.writeUInt8(12, 12);
      head.writeUInt16LE(this.root.position / 32, 14);
      head.writeUInt32LE(order.length, 16);
      head.writeUInt32LE(next, 36);
      await put(SUPER, head);
      for (const [i, node] of order.entries()) {
        const inode = Buffer.alloc(INODE), { seconds, nanoseconds } = node.time ?? { seconds: this.latest, nanoseconds: 0 };
        inode.writeUInt16LE(node.tail ? 5 : 1, 0); // 64 bytes, with or without data that follows
        inode.writeUInt16LE(node.attributes.length ? (node.attributes.length - 12) / 4 + 1 : 0, 2);
        inode.writeUInt16LE(node.mode, 4);
        inode.writeBigUInt64LE(BigInt(node.size), 8);
        inode.writeUInt32LE(node.start ?? node.rdev, 16);
        inode.writeUInt32LE(i + 1, 20);
        inode.writeUInt32LE(node.uid, 24);
        inode.writeUInt32LE(node.gid, 28);
        inode.writeBigUInt64LE(BigInt(seconds), 32);
        inode.writeUInt32LE(nanoseconds, 40);
        inode.writeUInt32LE(node.links, 44);
        await put(node.position, inode);
        await put(node.position + INODE, node.attributes);
        if (node.tail) await put(node.position + INODE + node.attributes.length, content(node, node.size - node.tail, node.tail));
      }
      for (const node of stored) {
        const length = node.size - node.tail;
        for (let done = 0; done < length; done += 1 << 20) await put(node.start * BLOCK + done, content(node, done, Math.min(1 << 20, length - done)));
      }
      // Zeros up to the end of the last block.
      await room(next * BLOCK - 1);
      used = next * BLOCK - written;
      await flush();
      output.end();
      await failed;
    } catch (error) {
      output.destroy();
      throw error;
    } finally {
      fs.closeSync(input);
    }
    return order.reduce((sum, node) => node.children ? sum : sum + node.size, 0);
  }
}
