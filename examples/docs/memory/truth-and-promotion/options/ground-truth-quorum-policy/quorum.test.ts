import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quorum.ts";

test("the quorum is normalised on the contract and enforced by decidePromotion, not by the receipt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { contract, receipt, demanded, escalated, plain, refused } = await main();
  assert.deepEqual(contract.quorum, {
    minDecisiveOracles: 2, minDistinctKinds: 2, minIndependentOracles: 1, rejectWarnings: true, maxOracles: 4
  });
  assert.equal(receipt.status, "passed");
  assert.equal(demanded.decision, "reject");
  assert.deepEqual((demanded.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes, ["quorum_not_satisfied"]);
  assert.equal(escalated.decision, "needs_human", "insufficientDisposition decides the severity");
  assert.equal(plain.decision, "promote");
  assert.equal(refused, "quorum.minDistinctKinds must be a non-negative finite number.");
});
