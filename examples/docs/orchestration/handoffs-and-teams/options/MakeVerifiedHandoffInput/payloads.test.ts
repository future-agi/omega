// A pass keeps its command, output and reason, and drops blank ones; a refutation is kept only with
// a reason or evidence, so a role alone is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./payloads.ts";

test("the payload fields makeVerifiedHandoff keeps", async () => {
  const result = await main();
  assert.deepEqual(result.pass, {
    verified: true,
    scoredHandoff: {
      verificationCommand: "node check-total.mjs 64.80",
      observedOutput: "ok total=64.80",
      reason: "The recomputed total matches the quote."
    }
  });
  assert.deepEqual(result.passWithBlanks, {
    verified: true,
    scoredHandoff: { verificationCommand: "node check-total.mjs 64.80" }
  });
  assert.deepEqual(result.roleOnly, { verified: false });
  assert.deepEqual(result.evidenceOnly, {
    verified: false,
    refutation: { role: "price-checker", evidence: "expected 64.80, got 69.98" }
  });
});
