// The throttled llm job is rescheduled a minute ahead and the image job is leased instead; nothing is
// leasable until the minute passes; then, with budget, the llm job is leased.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pressure.ts";

test("pressureOf reschedules throttled jobs instead of dropping them", async () => {
  const { first, none, held, later, events } = await main();
  assert.equal(first.item.idempotencyKey, "resize-1");
  assert.equal(none, undefined);
  assert.equal(held.notBefore, 60_000);
  assert.equal(held.attempts, 0);
  assert.equal(later.item.idempotencyKey, "summarize-1");
  assert.ok(events.includes("rescheduled:summarize-1"));
});
