// returnWithProof releases a value only with passing proof, feeds the failed evidence back, and an
// empty proof list proves nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./proof-gate.ts";

test("retries with the failed proof's evidence until every proof passes", async () => {
  const { gated, seen, once, empty } = await main();
  assert.deepEqual([gated.proven, gated.value, gated.attempts], [true, "42", 3]);
  assert.equal(gated.evidence, "a number | equals 42");
  // Attempt 1 gets no evidence; attempt 2 the number check's; attempt 3 the answer check's.
  assert.deepEqual(seen, [undefined, "not a number: forty-two", "a number | got 41"]);
  // One attempt by default: the failed value comes back with proven false.
  assert.deepEqual([once.proven, once.value, once.attempts, once.evidence], [false, "41", 1, "got 41"]);
  assert.deepEqual([empty.proven, empty.failure], [false, "missing"]);
});
