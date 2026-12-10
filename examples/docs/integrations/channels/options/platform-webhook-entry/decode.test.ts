import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decode.ts";

test("decode returns a message, undefined to ignore the request, or throws for a malformed body", async () => {
  const { message, receipt, garbage } = await main();
  assert.deepEqual(message, {
    status: 200,
    body: { ok: true, status: "ok", sessionKey: "sms:dm:+15550100", reply: 'Got "Where is my parcel?"' }
  });
  assert.deepEqual(receipt, { status: 200, body: { ok: true, ignored: true } });
  assert.deepEqual(garbage, { status: 400, body: { ok: false, reason: "invalid_body" } });
});
