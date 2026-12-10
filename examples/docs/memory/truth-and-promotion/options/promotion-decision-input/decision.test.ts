import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decision.ts";

test("only a promote decision backed by passing receipts allows promotion", async (t) => {
  t.mock.method(console, "log", () => {});
  const { decision, reject, refusals } = await main();
  assert.equal(decision.id, "promo-terms-1");
  assert.equal(decision.decidedAt, "2026-09-25T10:00:00.000Z");
  assert.equal(decision.decidedBy, "dana@acme.example");
  assert.deepEqual(decision.subject.blastRadius, { scope: "tenant" });
  assert.equal(decision.subject.riskTier, "medium");
  assert.deepEqual(decision.proofReceiptRefs, ["proof:terms-review"]);
  assert.equal(decision.rollbackRef, "promo-terms-0");
  assert.deepEqual(decision.obligations, { monitor: { windowMs: 604800000, signal: "billing.disputes" } });
  assert.equal(reject.decision, "reject");
  assert.deepEqual(reject.groundTruthReceipts, []);
  assert.match(reject.id, /^promo_/);
  const noPass = "PromotionDecision cannot promote without at least one passed or warning GroundTruthReceipt and no failed or oracle_insufficient receipt.";
  assert.deepEqual(refusals, {
    "promote on a failed receipt": noPass,
    "promote with no receipt": noPass,
    "blank reason": "reason is required.",
    "zero monitor window": "obligations.monitor.windowMs must be a positive finite number."
  });
});
