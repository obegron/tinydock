// Private to the experiment. Checksums catch corruption, not hostile input.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const digest = data => createHash("sha256").update(data).digest("hex");

export function compatibility(dist) {
  // The worker relies on specific minified import names and callback signatures.
  const emulator = [
    ["x86_64emu-wasm.js", "b9e33d974608283d6f00ce9459b2320bfccf3cd553ccded098bffeda5061429e"],
    ["x86_64emu-wasm.wasm", "2f41a743733d8369e53dbe068b243d91dc7136183e325e62cd6d1e895824e65b"],
  ];
  for (const [file, hash] of emulator) {
    if (digest(fs.readFileSync(path.join(dist, file))) !== hash) {
      throw new Error(`Unsupported emulator build (${file})`);
    }
  }
  const image = createHash("sha256");
  const files = fs.readdirSync(path.join(dist, "rootfs/files")).sort();
  for (const name of ["tinydock.cfg", "kernel-tinydock.bin", "rootfs/head", ...files.map(f => "rootfs/files/" + f)]) {
    image.update(JSON.stringify([name, digest(fs.readFileSync(path.join(dist, name)))]));
  }
  return { format: 2, node: process.version, arch: process.arch, platform: process.platform,
    emulator: digest(JSON.stringify(emulator)), image: image.digest("hex") };
}

export function readManifest(dir, expected) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== value) throw new Error(`Incompatible snapshot: ${key} differs`);
  }
  if (typeof manifest.docker !== "boolean" || !/^[0-9a-f]{64}$/.test(manifest.stateHash)) {
    throw new Error("Invalid snapshot manifest");
  }
  return manifest;
}

export function verifiedFile(file, expected) {
  const data = fs.readFileSync(file);
  if (digest(data) !== expected) throw new Error(`Snapshot checksum mismatch: ${path.basename(file)}`);
  return data;
}
