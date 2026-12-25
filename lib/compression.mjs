// Private to one emulator worker. Match FILTER_CHUNK in rootfs/tdio.c.
import { randomUUID } from "node:crypto";
import { createGunzip, createGzip } from "node:zlib";

const chunk = 512 << 10;
const maxStreams = 8;
const idleMs = 120000;

export class Compression {
  #streams = new Map();

  assertIdle() {
    if (this.#streams.size) throw new Error("Finish guest compression streams before saving a snapshot");
  }

  // The guest went back to a time without streams.
  clear() { for (const id of [...this.#streams.keys()]) this.#close(id); }

  async handle(query, body) {
    const op = query.get("op");
    if (body?.length > chunk) throw new Error("Compression input too large");
    if (op === "gzip" || op === "gunzip") {
      if (this.#streams.size >= maxStreams) throw new Error("Too many compression streams");
      const id = randomUUID();
      const session = new Filter(op);
      this.#streams.set(id, session);
      session.timer = setTimeout(() => this.#close(id), idleMs).unref();
      return Buffer.from(id);
    }
    const id = query.get("id");
    if (op === "cancel") {
      this.#close(id);
      return Buffer.from("ok");
    }
    const session = this.#streams.get(id);
    if (!session || session.busy) throw new Error("Unknown or busy compression stream");
    // A write without input keeps a stream alive while a slow producer
    // has nothing to send. It touches neither zlib nor the stream state.
    if (op === "write" && !body?.length && !session.draining && !session.ended) {
      session.timer.refresh();
      return Buffer.from("I");
    }
    session.busy = true;
    try {
      session.timer.refresh();
      const reply = await session.step(op, body);
      if (session.ended && !session.draining) this.#close(id);
      return reply;
    } catch (error) {
      this.#close(id);
      throw error;
    } finally {
      session.busy = false;
    }
  }

  #close(id) {
    const session = this.#streams.get(id);
    if (!session) return;
    this.#streams.delete(id);
    clearTimeout(session.timer);
    session.codec.destroy();
  }
}

class Filter {
  constructor(op) {
    const options = { chunkSize: 64 << 10 };
    const codec = this.codec = op === "gzip" ? createGzip(options) : createGunzip(options);
    this.parts = [];
    this.bytes = 0;
    this.draining = false;
    codec.on("readable", () => this.pump());
    codec.on("end", () => {
      this.ended = true;
      this.pump();
    });
    codec.on("error", error => this.reject?.(error));
    codec.on("close", () => this.reject?.(new Error("Compression stream closed")));
  }

  // Read only while the guest has an outstanding request. In particular,
  // one small gunzip write can expand into hundreds of bounded replies.
  pump() {
    if (!this.resolve) return;
    while (this.codec.readableLength && this.bytes < chunk) {
      const data = this.codec.read(Math.min(this.codec.readableLength, chunk - this.bytes));
      this.parts.push(data);
      this.bytes += data.length;
    }
    if (!this.codec.readableLength) this.codec.read(0);
    this.draining = this.bytes === chunk && !this.ended;
    if (!this.draining && !this.ended && !this.written) return;
    const flag = this.draining ? "M" : this.ended ? "D" : "I";
    this.resolve(Buffer.concat([Buffer.from(flag), ...this.parts], this.bytes + 1));
    this.resolve = this.reject = null;
    this.parts = [];
    this.bytes = 0;
  }

  step(op, body) {
    if ((this.codec.destroyed && !this.ended) || this.draining !== (op === "drain"))
      throw new Error("Invalid compression stream state");
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      if (op === "drain") return this.pump();
      // The POST body aliases WASM memory, which may change after this turn.
      const input = Buffer.from(body ?? []);
      this.written = false;
      if (op === "end") this.codec.end(input);
      else if (op === "write" && input.length) {
        this.codec.write(input, error => {
          if (error) return reject(error);
          this.written = true;
          this.pump();
        });
      } else reject(new Error("Invalid compression operation"));
    });
  }
}
