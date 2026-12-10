// Pins the Tools page's failure block: what the caller gets and what the model is sent per call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./failure-output.ts";

test("each failed call becomes a result the model reads; the run goes on", async (t) => {
  t.mock.method(console, "log", () => {});
  const invalid = "Invalid input for get_order: input.orderId must be a string. Fix the arguments and call the tool again.";
  const denied = "tool 'refund_order' is not permitted for agent 'order-desk' (not in its runtime tool allowlist).";
  assert.deepEqual(await main(), [
    `call_1 get_order ok=false error=${invalid}`,
    "call_2 get_order ok=false error=Order A-404 not found.",
    `call_3 refund_order ok=false error=${denied}`,
    "call_4 get_order ok=true",
    "",
    "the model is sent:",
    `call_1 {"ok":false,"error":"${invalid}"}`,
    'call_2 {"ok":false,"error":"Order A-404 not found."}',
    `call_3 {"error":"runtime tool allowlist denied","reason":"${denied}"}`,
    'call_4 {"orderId":"A-1","status":"shipped"}'
  ]);
});
