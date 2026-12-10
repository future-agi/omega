// acme's repeat is deduped; beta's same key is a different job; the reminder is not leasable before
// its notBefore; a done job still dedups a late repeat; a blank key is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./enqueue.ts";

test("idempotency per tenant, notBefore, priority, maxAttempts and processId", async () => {
  const { acme, acmeAgain, beta, later, leasable, doneAgain, invalid } = await main();
  assert.equal(acmeAgain.deduped, true);
  assert.equal(beta.deduped, false);
  assert.notEqual(beta.item.id, acme.item.id);
  assert.equal(acme.item.processId, "proc-17");
  assert.deepEqual([later.item.priority, later.item.maxAttempts, later.item.notBefore], ["high", 5, 3_600_000]);
  assert.equal(acme.item.priority, "normal");
  assert.equal(acme.item.maxAttempts, 3);
  assert.deepEqual(leasable.sort(), ["acme/report-sept", "beta/report-sept"]);
  assert.equal(doneAgain.deduped, true);
  assert.equal(doneAgain.item.state, "done");
  assert.equal(invalid, "idempotencyKey must be a non-empty string.");
});
