// Each evidence field decides the verdict; `now` is the evaluation clock, not the decision's time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./evidence.ts";

test("promote, needs_human and reject, with the codes of the rules that failed", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const decisions = main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["strong CI verifier: promote"],
    ["no receipts: needs_human [no_receipt]"],
    ["no producer named: needs_human [missing_producer_identity]"],
    ["graded by its producer: reject [self_authored_grader]"],
    ["weak verifier: reject [weak_only_verification]"],
    ["two hours later: reject [stale_receipt]"]
  ]);
  const promoted = decisions["strong CI verifier"];
  assert.equal(promoted.decidedBy, "omega-promotion-policy");
  assert.match(promoted.reason, /^omega-promotion-policy\/v0 subject=release:support-bot@2\.1\.0 decision=promote codes=\[\]$/);
  assert.equal(promoted.groundTruthReceipts.length, 1, "the receipts travel with the decision");
  const policy = promoted.metadata?.promotionPolicy as { evaluatedAt: string; requiredTrustTier: string; rules: unknown[] };
  assert.equal(policy.evaluatedAt, "2026-09-24T10:30:00.000Z");
  assert.equal(policy.requiredTrustTier, "strong");
  assert.equal(policy.rules.length, 15, "every built-in rule reports, passed or not");
  assert.notEqual(promoted.decidedAt, policy.evaluatedAt, "decidedAt is the real time of the decision");
  assert.match(promoted.id, /^promo_/);
});
