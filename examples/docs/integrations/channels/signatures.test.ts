import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { main } from "./signatures.ts";

test("the header is sha256=<hex HMAC-SHA256 of the raw body>; only the exact body and secret verify", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { header, checks } = await main();
  const expected = createHmac("sha256", "replace-with-a-long-random-secret").update('{"chatId":"cust-1","text":"hi"}').digest("hex");
  assert.equal(header, `sha256=${expected}`);
  assert.deepEqual(checks, {
    prefixed: true, bareHex: true, otherBody: false, emptySecret: false, missingHeader: false, token: true, wrongToken: false
  });
  assert.deepEqual(log.mock.calls.slice(1).map((call) => call.arguments[0]), [
    "prefixed: true", "bareHex: true", "otherBody: false", "emptySecret: false", "missingHeader: false", "token: true", "wrongToken: false"
  ]);
});
