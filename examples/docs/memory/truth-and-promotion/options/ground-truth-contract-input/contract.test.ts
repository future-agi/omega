import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./contract.ts";

test("a contract refuses a receipt from a disallowed kind, a weaker tier or without its evidence", async (t) => {
  t.mock.method(console, "log", () => {});
  const { contract, outcomes } = await main();
  assert.equal(contract.id, "memory-billing-facts");
  assert.equal(contract.insufficientDisposition, "fail_closed");
  assert.deepEqual(contract.requiredEvidenceRefs, ["terms-page"]);
  assert.equal(contract.freshnessMs, 30 * 24 * 60 * 60 * 1000);
  assert.deepEqual(contract.coverage, { facts: "payment terms" });
  assert.deepEqual(outcomes, {
    // A receipt from 2020 is still built: receipt creation does not apply freshnessMs.
    "a strong human review": "built, passed",
    "a model judge": "refused: GroundTruth verifier kind model_judge is not allowed by contract memory-billing-facts.",
    "a weak human review": "refused: GroundTruth verifier trust tier weak does not satisfy required tier medium.",
    "no evidence ref": "refused: GroundTruthReceipt is missing required evidence refs: terms-page"
  });
});
