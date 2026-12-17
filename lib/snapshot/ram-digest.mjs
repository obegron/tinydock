import { createHash } from "node:crypto";
import { block, check, blockCodec } from "./format.mjs";

// V1 hashes the entire byte stream. V2 hashes the ordered binary SHA-256
// digests of fixed-size blocks, independent of compression and pack cuts.
// A short final block is hashed at its actual length, without padding.
export function ramDigest(codec) {
  const root = createHash("sha256");
  if (codec !== blockCodec) return root;
  let leaf, used = 0, zeroDigest;
  return {
    update(bytes) {
      // Only a proven full zero block may use this shortcut.
      if (bytes === null) {
        check(!used);
        zeroDigest ??= createHash("sha256").update(Buffer.alloc(block)).digest();
        root.update(zeroDigest);
        return;
      }
      // Native frames and pack chunks never straddle block boundaries.
      check(bytes.length > 0 && used + bytes.length <= block);
      leaf ??= createHash("sha256");
      leaf.update(bytes);
      used += bytes.length;
      if (used === block) {
        root.update(leaf.digest());
        leaf = undefined;
        used = 0;
      }
    },
    digest(encoding) {
      if (leaf) root.update(leaf.digest());
      return root.digest(encoding);
    },
  };
}
