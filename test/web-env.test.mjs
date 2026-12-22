import assert from "node:assert/strict";
import test from "node:test";

let parseEnv;
try {
  ({ parseEnv } = await import("../lib/web/settings.mjs"));
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND" && error.code !== "ERR_MODULE_NOT_FOUND") throw error;
}

test("Run accepts NAME=value lines and explains invalid ones", { skip: !parseEnv && "web dependencies omitted" }, () => {
  assert.deepEqual(parseEnv("POSTGRES_PASSWORD=a=b c\r\n# comment\n\n  POSTGRES_HOST_AUTH_METHOD=trust  \nEMPTY="),
    ["POSTGRES_PASSWORD=a=b c", "POSTGRES_HOST_AUTH_METHOD=trust", "EMPTY="]);
  assert.deepEqual(parseEnv(""), []);
  assert.throws(() => parseEnv("1BAD=x"), /line 1: use NAME=value/);
  assert.throws(() => parseEnv("OK=1\nNOVALUE"), /line 2: NOVALUE needs a value/);
  assert.throws(() => parseEnv("A B=c"), /line 1/);
  assert.throws(() => parseEnv(Array.from({ length: 201 }, (_, i) => `V${i}=1`).join("\n")), /At most 200/);
});
