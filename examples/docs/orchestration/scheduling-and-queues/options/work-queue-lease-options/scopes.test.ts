// The scoped leases take beta's email, then acme's; no email job is left; the pdf job stays queued.
// The complete was stamped with the time given to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./scopes.ts";

test("lease scopes and list filters", async () => {
  const result = await main();
  assert.deepEqual(result.leased, ["b1", "a2"]);
  assert.equal(result.noMoreEmail, undefined);
  assert.deepEqual(result.queued, ["a1"]);
  assert.deepEqual(result.acme, ["a1", "a2"]);
  assert.deepEqual(result.emailDone, ["b1"]);
  assert.ok(result.events.includes("completed@5"));
});
