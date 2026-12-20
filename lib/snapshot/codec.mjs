import { availableParallelism } from "node:os";
import { on } from "node:events";
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import { promisify } from "node:util";
import v8 from "node:v8";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { memoryFrames, parallelFrames } from "./memory-reader.mjs";
import { openPacks } from "./pack-reader.mjs";
import { openZero, copyFreshBlock } from "./ram-copy.mjs";
import { parallelDigest } from "./parallel-digest.mjs";
import { ramDigest } from "./ram-digest.mjs";
import { abi, emulator, block, blockCodec, maxState, sha, identity, imageDigest, checkCompatibility,
  parseIndex, check, verifiedFile } from "./format.mjs";

const compress = data => zlib.zstdCompressSync(data, {
  params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
});
const uint = n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;

// Bochs state (lib/snapshot/bochs.mjs): the stack pointer, the host clock,
// the agent's pending long poll and the emulator's open files.
function validateBochsState(s, heap) {
  check(uint(s.size) && s.size === heap && heap > 0 && heap <= 2 ** 31 && !(heap % 65536));
  check(uint(s.stack) && s.stack < heap && uint(s.next));
  check(Number.isFinite(s.monotonic) && s.monotonic >= 0);
  check(uint(s.poll.handle) && uint(s.poll.arg) && s.poll.arg < heap && uint(s.poll.callback));
  check(Array.isArray(s.fds) && s.fds.length <= 64);
  for (const f of s.fds) {
    check(uint(f.fd) && f.fd > 2 && f.fd < 4096 && uint(f.flags) && uint(f.position));
    check(typeof f.path === "string" && /^(\/pack\/[A-Za-z0-9._-]+|\/dev\/null)$/.test(f.path));
  }
}

export function validateState(s, heap) {
  if (s?.engine === "bochs") return validateBochsState(s, heap);
  check(uint(s.size) && s.size === heap && heap > 0 && heap <= 2 ** 31 && !(heap % 65536));
  check(uint(s.stack) && s.stack < heap && uint(s.next) && uint(s.nextFile));
  check(Number.isFinite(s.monotonic) && s.monotonic >= 0);
  check(uint(s.poll.handle) && uint(s.poll.arg) && s.poll.arg < heap && uint(s.poll.callback));
  check(Array.isArray(s.timers) && s.timers.length && s.timers.length <= 1024);
  for (const timer of s.timers) {
    check(Array.isArray(timer) && timer.length === 3);
    const [fn, arg, delay] = timer;
    check(uint(fn) && uint(arg) && Number.isFinite(delay) && delay >= 0 && delay <= 2147483647);
  }
  check(s.files && typeof s.files === "object" && !Array.isArray(s.files));
  let total = 0;
  for (const [id, file] of Object.entries(s.files)) {
    check(/^\d+$/.test(id) && uint(+id) && file instanceof Uint8Array);
    total += file.length;
    check(total <= maxState);
  }
}

// Only decode trusted local state. Transport and inspection never invoke V8.
export function encode(dir, manifest, state, readBlock) {
  validateState(state, state.size);
  const raw = v8.serialize(state);
  check(raw.length <= maxState);
  const data = compress(raw);
  fs.writeFileSync(dir + "/state", data, { mode: 0o600 });
  const ram = ramDigest(blockCodec), pack = createHash("sha256");
  let size = 0;
  const fd = fs.openSync(dir + "/memory", "wx", 0o600);
  try {
    for (let offset = 0; offset < state.size; offset += block) {
      const bytes = readBlock(offset, Math.min(block, state.size - offset));
      check(bytes.length === Math.min(block, state.size - offset));
      ram.update(bytes);
      const frame = compress(bytes);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(frame.length);
      for (const buf of [len, frame]) {
        fs.writeFileSync(fd, buf);
        pack.update(buf);
        size += buf.length;
      }
    }
  } finally { fs.closeSync(fd); }
  const m = { ...manifest, format: 3, abi: manifest.abi ?? abi, codec: blockCodec, heap: state.size,
    guest: "linux/amd64", emulatorFiles: manifest.emulatorFiles ?? emulator, stateBytes: raw.length,
    stateHash: sha(raw), memoryHash: "sha256:" + ram.digest("hex"), blobs: [
      { role: "state", digest: sha(data), size: data.length },
      { role: "memory", digest: "sha256:" + pack.digest("hex"), size },
    ] };
  m.id = identity(m);
  return parseIndex(Buffer.from(JSON.stringify(m)));
}

// New WASM pages usually read as zero. Avoid allocating physical pages for
// identical RAM, but compare the whole range since the emulator initializes
// parts of the heap before restore. Stream hashes still cover every byte.
function restoreRam(heap, offset, bytes, profile) {
  profile?.start("ramCompare");
  const matches = bytes.equals(heap.subarray(offset, offset + bytes.length));
  if (!matches) {
    profile?.start("ramCopy");
    heap.set(bytes, offset);
  }
  profile?.ram(bytes.length, !matches);
  profile?.start("other");
}

// Consume both verified streams before deserializing state or resuming callbacks.
// Only state needs a contiguous buffer. RAM goes straight to the paused WASM heap.
export function decodePacked(dir, pin, expected, allocate, profile) {
  const { manifest, lengths, stream } = openPacks(dir, pin, profile);
  check(manifest.id === expected.id, "Packed snapshot identity mismatch");
  profile?.start("allocate");
  const raw = Buffer.allocUnsafe(lengths[0]);
  function fill(role, target) {
    profile?.start("other");
    let pos = 0;
    for (const chunk of stream(role)) {
      if (role) restoreRam(target, pos, chunk, profile);
      else {
        profile?.start("stateCopy");
        target.set(chunk, pos);
        profile?.start("other");
      }
      pos += chunk.length;
    }
    check(pos === lengths[role]);
  }
  fill(0, raw);
  profile?.start("allocate");
  fill(1, allocate(manifest.heap));
  profile?.start("deserialize");
  const state = v8.deserialize(raw);
  validateState(state, manifest.heap);
  return state;
}

// A worker costs more than hashing a few frames inline. Bound the queue
// independently of decompression so a slow hash never retains the whole VM.
function ramHasher(size, codec) {
  if (size < 64 * 1024 * 1024 || availableParallelism() === 1) {
    const hash = ramDigest(codec);
    return {
      phase: "ramHash",
      update(bytes) { hash.update(bytes); },
      digest() { return "sha256:" + hash.digest("hex"); },
    };
  }
  const worker = new Worker(new URL("./ram-hash-worker.mjs", import.meta.url), {
    workerData: { count: Math.ceil(size / block), codec }, execArgv: [],
  });
  const replies = on(worker, "message", { close: ["exit"] });
  let pending = 0;
  async function receive() {
    const { done, value } = await replies.next();
    check(!done, "RAM hash worker exited early");
    pending--;
    return value[0];
  }
  return {
    phase: "ramHashWait",
    async update(bytes) {
      // Zstd owns a dedicated output buffer. Transfer only after restoreRam.
      if (pending === 3) await receive();
      worker.postMessage(bytes, bytes ? [bytes.buffer] : []);
      pending++;
    },
    async digest() {
      while (pending > 1) await receive();
      return receive();
    },
    close() { return worker.terminate(); },
  };
}

const inflateState = promisify(zlib.zstdDecompress);

export async function readState(dir, m, profile, distDir) {
  const legacy = m.format === 2;
  let raw;
  if (legacy) {
    raw = verifiedFile(dir + "/state", m.stateHash, maxState, profile);
  } else {
    const stored = verifiedFile(dir + "/state", m.blobs[0].digest.slice(7), m.blobs[0].size, profile);
    profile?.start("stateDecompress");
    // A known state length allows Zstd to finish without concatenating buffers.
    const options = { maxOutputLength: m.stateBytes ?? maxState,
      chunkSize: m.stateBytes ? Math.max(64, m.stateBytes + 1) : undefined };
    if (distDir) {
      // The state worker can hash the image while libuv decompresses state.
      // Neither result can reach V8 until both operations have succeeded.
      [raw] = await Promise.all([
        inflateState(stored, options),
        Promise.resolve().then(() => checkCompatibility(m, { image: imageDigest(distDir) })),
      ]);
    } else {
      raw = zlib.zstdDecompressSync(stored, options);
    }
    profile?.start("stateHash");
    check(sha(raw) === m.stateHash && (!m.stateBytes || m.stateBytes === raw.length));
  }
  return raw;
}

function deserialize(raw, m, profile) {
  profile?.start("deserialize");
  const s = v8.deserialize(raw);
  validateState(s, m.format === 2 ? s.size : m.heap);
  return s;
}

// zeroFrom is an allocator guarantee, never a hint from a snapshot.
export async function decode(dir, m, allocate, profile, { distDir, zeroFrom = Infinity } = {}) {
  // Native manifests specify the heap independently of the serialized state.
  // Overlap guest image verification and state decompression with RAM.
  if (m.format === 3 && (distDir || m.stateBytes >= 32 * 1024 * 1024) && availableParallelism() > 1) {
    profile?.start("stateWait");
    const worker = new Worker(new URL("./state-worker.mjs", import.meta.url), {
      workerData: { dir, manifest: m, distDir }, execArgv: [],
    });
    // Record failures immediately even if RAM is still in flight.
    const result = {};
    worker.on("message", raw => { result.raw = raw; });
    worker.on("error", error => { result.error = error; });
    const exited = new Promise(resolve => worker.once("exit", resolve));
    try {
      await decodeRam(dir, m, allocate, profile, { size: m.heap, stateJob: result, zeroFrom });
      profile?.start("stateWait");
      const code = await exited;
      if (result.error) throw result.error;
      check(code === 0 && result.raw, "State worker exited early");
      return deserialize(result.raw, m, profile);
    } finally {
      await worker.terminate();
    }
  }
  if (distDir && m.format === 3) checkCompatibility(m, { image: imageDigest(distDir) });
  const s = deserialize(await readState(dir, m, profile), m, profile);
  await decodeRam(dir, m, allocate, profile, { size: s.size, chunks: s.chunks, zeroFrom });
  return s;
}

async function decodeRam(dir, m, allocate, profile, { size, chunks, stateJob, zeroFrom }) {
  const legacy = m.format === 2;
  const count = Math.ceil(size / block);
  if (legacy) check(Array.isArray(chunks) && chunks.length === count);
  profile?.start("allocate");
  const heap = allocate(size);
  profile?.start("other");
  // Only large stored blobs amortize another worker alongside the VM,
  // state decoder and RAM hasher. Sparse heaps can be large on paper.
  const cpus = availableParallelism();
  const read = !legacy && m.blobs[1].size >= (128 << 20) && cpus >= 4
    ? parallelFrames : memoryFrames;
  // A second hash worker pays off on large, dense native snapshots.
  const parallel = read === parallelFrames && m.codec === blockCodec && cpus >= 8;
  const ram = legacy ? null : parallel ? parallelDigest() : ramHasher(size, m.codec);
  // Prefaulting consumes additional thread-pool time and memory bandwidth.
  const zeroFd = parallel && zeroFrom < size
    ? openZero() : undefined;
  try {
    const zeros = !legacy && m.codec === blockCodec && size >= block ? Buffer.alloc(block) : null;
    const options = { dir, size, chunks: legacy ? chunks : undefined,
      blob: legacy ? undefined : m.blobs[1], zeroFrame: zeros && compress(zeros) };
    let i = 0;
    for await (const bytes of read(options, profile)) {
      if (stateJob?.error) throw stateJob.error;
      const offset = i * block;
      const frame = bytes ?? zeros;
      check(frame.length === Math.min(block, size - offset));
      if (bytes === null && offset >= zeroFrom) {
        profile?.ram(block, false);
      } else if (zeroFd !== undefined && offset >= zeroFrom && frame.length === block) {
        // Preserve sparse pages for alternate encodings of zero blocks.
        profile?.start("ramCompare");
        const empty = frame.equals(zeros);
        if (!empty) {
          profile?.start("ramCopy");
          await copyFreshBlock(zeroFd, heap, offset, frame);
        }
        profile?.ram(block, !empty);
      } else restoreRam(heap, offset, frame, profile);
      if (!legacy) {
        profile?.start(ram.phase);
        await ram.update(bytes);
      }
      i++;
    }
    check(i === count);
    if (!legacy) {
      profile?.start(ram.phase);
      check(await ram.digest() === m.memoryHash, "RAM checksum mismatch");
    }
  } finally {
    try { await ram?.close?.(); }
    finally { if (zeroFd !== undefined) fs.closeSync(zeroFd); }
  }
}
