// Admission with your own outcomes: the forge promotes a tool that reaches both cases; a flaky tool is
// refused at reliabilityThreshold 1 and promoted at 0.6; a producer named as the verifier is refused;
// every decision is in the ledger under the decider's name and the chain verifies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./probe-plan.ts";

test("probe plan, reliability and the producer rule", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "forge: adopted=true promote",
    "flaky, producer fx-agent, threshold 1: reject; refused: omega-promotion-policy/v0 " +
      "subject=tool:convert_v2 decision=reject codes=[failed_receipt]",
    "flaky, producer fx-agent, threshold 0.6: promote; admitted: +2 reachable outcome(s) " +
      "[100 at 1.1, 0.5 at 2], +1.000 bits - receipt-backed promote recorded",
    "flaky, producer omega-empowerment-probes, threshold 0.6: reject; refused: omega-promotion-policy/v0 " +
      "subject=tool:convert_v2 decision=reject codes=[self_authored_grader]",
    "ledger: promote by platform-team, reject by platform-team, promote by platform-team, " +
      "reject by platform-team; chain valid=true"
  ]);
});
