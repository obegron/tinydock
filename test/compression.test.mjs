import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { Compression } from "../lib/compression.mjs";

const chunk = 512 << 10;
const request = (host, op, id, body) => host.handle(new URLSearchParams({ op, id }), body);
const open = async (host, mode) => String(await request(host, mode));

async function filter(host, mode, input, size = chunk) {
  const id = await open(host, mode);
  const output = [];
  for (let offset = 0; ; offset += size) {
    const body = Buffer.from(input.subarray(offset, offset + size));
    const last = body.length < size;
    const pending = request(host, last ? "end" : "write", id, body);
    body.fill(0); // The emulator may reuse its request buffer immediately.
    let reply = await pending;
    for (;;) {
      assert.ok(reply.length > 0 && reply.length <= chunk + 1);
      output.push(reply.subarray(1));
      const flag = String.fromCharCode(reply[0]);
      if (flag !== "M") {
        assert.equal(flag, last ? "D" : "I");
        break;
      }
      reply = await request(host, "drain", id);
    }
    if (last) return Buffer.concat(output);
  }
}

test("filters interoperate with gzip across exact and partial chunk boundaries", async () => {
  const host = new Compression();
  for (const n of [0, 1, chunk - 1, chunk, chunk + 1, chunk * 3]) {
    const data = randomBytes(n);
    const [packed, raw] = await Promise.all([
      filter(host, "gzip", data), filter(host, "gunzip", gzipSync(data)),
    ]);
    assert.deepEqual(gunzipSync(packed), data);
    assert.deepEqual(raw, data);
    host.assertIdle();
  }
});

test("gunzip drains large expansions and concatenated members with split headers", async () => {
  const host = new Compression();
  const data = Buffer.alloc(20 * chunk);
  const packed = gzipSync(data);
  assert.deepEqual(await filter(host, "gunzip", packed), data);
  const members = Buffer.concat([gzipSync("first"), gzipSync("second")]);
  assert.equal(String(await filter(host, "gunzip", members, 3)), "firstsecond");
  host.assertIdle();
});

test("gunzip rejects truncated input, malformed headers and checksum failures", async () => {
  const host = new Compression();
  const corrupt = gzipSync(Buffer.alloc(4 * chunk));
  corrupt[corrupt.length - 8] ^= 1;
  for (const data of [Buffer.alloc(0), Buffer.from("bad"), gzipSync("hello").subarray(0, -1), corrupt]) {
    await assert.rejects(filter(host, "gunzip", data));
    host.assertIdle();
  }
});

test("active filters block capture, expire, and can be cancelled", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new Compression();
  const ids = await Promise.all(Array.from({ length: 8 }, () => open(host, "gzip")));
  assert.throws(() => host.assertIdle(), /before saving/);
  await assert.rejects(open(host, "gzip"), /Too many/);
  await request(host, "cancel", ids[0]);
  await assert.rejects(request(host, "end", ids[0]), /Unknown/);
  t.mock.timers.tick(120001);
  host.assertIdle();
});

test("oversized input and invalid protocol transitions are refused", async () => {
  const host = new Compression();
  const id = await open(host, "gzip");
  await assert.rejects(request(host, "write", id, Buffer.alloc(chunk + 1)), /too large/);
  await assert.rejects(request(host, "drain", id), /Invalid/);
  host.assertIdle();
});

test("concurrent writes are rejected and in-flight work can be cancelled", async () => {
  const host = new Compression();
  const id = await open(host, "gunzip");
  const pending = request(host, "write", id, gzipSync(Buffer.alloc(2 * chunk)));
  const duplicate = request(host, "write", id, Buffer.from("data"));
  await request(host, "cancel", id);
  await Promise.all([assert.rejects(duplicate, /busy/), assert.rejects(pending)]);
  host.assertIdle();
});

test("an empty write keeps a slow stream alive without changing its output", async () => {
  const host = new Compression();
  const id = await open(host, "gzip");
  for (let i = 0; i < 3; i++) assert.equal(String(await request(host, "write", id)), "I");
  const data = randomBytes(1000);
  const parts = [];
  for (const piece of [data.subarray(0, 10), data.subarray(10, 600)]) {
    const reply = await request(host, "write", id, Buffer.from(piece));
    assert.equal(String.fromCharCode(reply[0]), "I");
    parts.push(reply.subarray(1));
    assert.equal(String(await request(host, "write", id)), "I");
  }
  let reply = await request(host, "end", id, Buffer.from(data.subarray(600)));
  while (String.fromCharCode(reply[0]) === "M") { parts.push(reply.subarray(1)); reply = await request(host, "drain", id); }
  assert.equal(String.fromCharCode(reply[0]), "D");
  parts.push(reply.subarray(1));
  assert.deepEqual(gunzipSync(Buffer.concat(parts)), data);
});
