import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { readMocks } from "../lib/mock.mjs";
import { mockFile } from "../lib/record.mjs";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdef";
const answer = (address, { method = "GET", status = 200, headers = [], sent = [], body = "", ...more } = {}) => {
  const url = new URL(address);
  return { method, secure: url.protocol === "https:", host: url.host, path: url.pathname + url.search, status, sent, headers, body: Buffer.from(body).toString("base64"), ...more };
};
const json = ["Content-Type", "application/json"];

test("no secret of a program gets into the file", () => {
  const { mocks, files, removed } = mockFile([
    answer("https://api.example/me", { sent: ["Authorization", "Bearer my-own-token-1", "Cookie", "sid=cookie-value-9"], headers: [...json, "Set-Cookie", "sid=fresh-value; Path=/; HttpOnly", "Date", "now", "X-Session-Token", "zzz"], body: JSON.stringify({ id: 1, echo: "it was my-own-token-1", access_token: "t0", refreshToken: "t1", token_type: "bearer", "npm-signature": "public", nested: [{ password: "p", jwt: JWT }] }) }),
    answer("https://api.example/hook/my-own-token-1/x?api_key=abcdef99&page=2", { body: "seen abcdef99 and cookie-value-9" }),
    answer("https://api.example/bot123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-/send", { body: "ok" }),
    answer("https://api.example/basic", { sent: ["authorization", "Basic " + Buffer.from("someone:hunter2hunter2").toString("base64")], body: "x".repeat(5000) + "hunter2hunter2" }),
    answer("https://api.example/config", { body: `url=postgres://me:dbpass@db/x ghp_abcdefghijklmnop1234 ${JWT}\n-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----` }),
  ]);
  const all = JSON.stringify(mocks) + [...files].map(([name, content]) => name + content).join();
  for (const secret of ["my-own-token-1", "cookie-value-9", "fresh-value", "zzz", '"t0"', '"t1"', '"p"', JWT, "abcdef99", "AAEhBOweik6ad9r", "hunter2", "dbpass", "ghp_", "MIIE"]) assert.ok(!all.includes(secret), secret);
  assert.deepEqual(mocks["GET https://api.example/me"], { json: { id: 1, echo: "it was removed-by-tinydock", access_token: "removed-by-tinydock", refreshToken: "removed-by-tinydock", token_type: "bearer", "npm-signature": "public", nested: [{ password: "removed-by-tinydock", jwt: "removed-by-tinydock" }] }, headers: { "Set-Cookie": "sid=removed-by-tinydock; Path=/; HttpOnly", "X-Session-Token": "removed-by-tinydock" } });
  assert.ok(mocks["GET https://api.example/hook/*/x?api_key=*&page=2"]);
  assert.ok(mocks["GET https://api.example/*/send"]);
  assert.ok(removed >= 14, String(removed));
});

test("answers come in turn, exact addresses first, and the file can be read", () => {
  const { mocks, files, skipped } = mockFile([
    answer("http://a.example:80/list"), answer("http://a.example/list?page=1", { headers: json, body: "[1]" }), answer("http://a.example/list?key=abc"),
    answer("https://a.example/job", { status: 202, headers: json, body: '{"done":false}' }), answer("https://a.example/job", { status: 202, headers: json, body: '{"done":false}' }), answer("https://a.example/job", { headers: json, body: '{"done":true}' }),
    answer("https://a.example/img/logo.png", { headers: ["Content-Type", "image/png"], body: Buffer.from([137, 80, 0, 255]) }), answer("https://a.example/copy.png", { headers: ["Content-Type", "image/png"], body: Buffer.from([137, 80, 0, 255]) }),
    answer("https://a.example/packed", { headers: ["Content-Encoding", "gzip", "Content-Type", "text/plain"], body: gzipSync("hello") }),
    answer("https://a.example/v1/files/0a1b2c3d4e5f60718293a4b5c6d7e8f901234567"), answer("https://gone.example/", { problem: "cannot be reached: ENOTFOUND" }),
  ]);
  assert.deepEqual(Object.keys(mocks).filter(key => key.includes("/list")), ["GET http://a.example/list?page=1", "GET http://a.example/list?key=*", "GET http://a.example/list"]);
  assert.deepEqual(mocks["GET https://a.example/job"], [{ status: 202, json: { done: false } }, { json: { done: true } }]);
  assert.equal(mocks["GET https://a.example/packed"].text, "hello");
  assert.deepEqual([...files.keys()], ["1-logo.png"]);
  assert.equal(mocks["GET https://a.example/copy.png"].file, "answers/1-logo.png");
  assert.deepEqual(skipped, ["GET https://gone.example/ cannot be reached: ENOTFOUND"]);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-record-"));
  try {
    fs.mkdirSync(path.join(folder, "answers"));
    for (const [name, content] of files) fs.writeFileSync(path.join(folder, "answers", name), content);
    fs.writeFileSync(path.join(folder, "m.json"), JSON.stringify(mocks));
    assert.equal(readMocks(path.join(folder, "m.json")).length, Object.keys(mocks).length);
  } finally { fs.rmSync(folder, { recursive: true }); }
});

test("requests go to the real host and back, and only wanted ones are kept", { timeout: 20000 }, async () => {
  const child = fork(new URL("./fixtures/record-client.cjs", import.meta.url), { execArgv: [] }), answers = [];
  const results = await new Promise((resolve, reject) => {
    child.on("message", ({ type, answer, results }) => { if (type === "recorded") answers.push(answer); if (results) resolve(results); });
    child.on("exit", code => reject(new Error(`ended with ${code}`)));
  });
  assert.deepEqual(results, { http: "200 GET /a identity", post: "201 POST body", chunked: "200 DELETE these", secure: "200 GET /s identity", unwanted: "200 GET /other none", unwantedTls: "200 GET /t none", raw: "hello from the server", echo: "you said hi", socket: "101 ping", down: "502", after: "200 GET /late none" });
  assert.deepEqual(answers.map(({ method, secure, host, path, status, problem }) => `${method} ${secure ? "https" : "http"} ${host}${path} ${status ?? problem.split(":")[0]}`),
    ["GET http wanted.example/a 200", "POST http wanted.example/up 201", "DELETE http wanted.example/gone 200", "GET https wanted.example/s 200", "GET http wanted.example/down cannot be reached"]);
  assert.equal(Buffer.from(answers[1].body, "base64").toString(), "POST body");
});
