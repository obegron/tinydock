// For test/snapshot-storage.test.mjs, in a process of its own: the cache is in HOME, which
// is an empty folder here. Two pulls of the same snapshot at once.
import fs from "node:fs";
import path from "node:path";
import { BOCHS_FILES } from "../../lib/dist.mjs";
import { encode } from "../../lib/snapshot/codec.mjs";
import { bochsPins, compatibility, sha } from "../../lib/snapshot/format.mjs";

const home = process.argv[2];
if (!home) process.exit(); // node --test also starts this file by itself
const put = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, path.basename(file)); };
const dist = path.join(home, "dist"), source = path.join(home, "source");
for (const file of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", "rootfs/files/1"]) put(path.join(dist, file));
for (const file of BOCHS_FILES) put(path.join(home, "bochs", file));
process.env.TINYDOCK_BOCHS_DIR = path.join(home, "bochs");
Object.assign(process.env, { TINYDOCK_S3_ACCESS_KEY_ID: "test", TINYDOCK_S3_SECRET_ACCESS_KEY: "test" });
fs.mkdirSync(source);
const manifest = encode(source, { ...compatibility(dist), emulatorFiles: bochsPins(path.join(home, "bochs")), docker: false, ip: "" },
  { engine: "bochs", size: 1 << 20, stack: 1, next: 1, monotonic: 1, fds: [], poll: { handle: 1, arg: 0, callback: 0 } }, (_, length) => Buffer.alloc(length, 3));
const index = Buffer.from(JSON.stringify(manifest)), { storageCommand } = await import("../../lib/snapshot/transfer.mjs");
globalThis.fetch = async ({ pathname }) => {
  await new Promise(resolve => setTimeout(resolve, 20));
  return new Response(pathname.includes("/indexes/") ? index : fs.readFileSync(path.join(source, manifest.blobs.find(({ digest }) => pathname.endsWith(digest.slice(7))).role)));
};
const pull = () => storageCommand(["pull", `s3://bucket/x@${sha(index)}`], dist, new AbortController().signal).then(({ id }) => id, error => error.message);
const ids = await Promise.all([pull(), pull()]);
console.log(JSON.stringify(ids.map(id => id === manifest.id || id)));
