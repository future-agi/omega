// With the derived key the corrected invoice replays the old result and is never sent. With the
// invoice in the key it is a new record and is sent. A step with no handler fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./keys-and-input.ts";

test("the derived key ignores input; an explicit key can include it", async () => {
  const { derived, keyed, noHandler, sent } = await main();
  assert.equal(derived[1]!.steps[0]!.replayed, true);
  assert.deepEqual(derived[1]!.steps[0]!.result, { sent: "INV-1" });
  assert.equal(keyed[1]!.steps[0]!.replayed, false);
  assert.equal(keyed[1]!.steps[0]!.idempotencyKey, "send-invoice:INV-2-corrected");
  assert.deepEqual(sent, ["INV-1", "INV-2", "INV-2-corrected"]);
  assert.equal(noHandler.status, "failed");
  assert.equal(noHandler.steps[0]!.error, "Durable task step send-invoice does not define a handler.");
  assert.deepEqual(derived[0]!.steps[0]!.metadata, { sequence: 1, channel: "email" });
});
