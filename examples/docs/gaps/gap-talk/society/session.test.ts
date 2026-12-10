// Society session receipts: a plan derives its required and dissent-carrying members from the society;
// a decision that ignores a critic's concern blocks the receipt; warnings do not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./session.ts";

test("captured dissent is ready, ignored dissent is blocked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plan } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "dissent captured: ready (deliberate=passed dissent=passed decide=passed); issues: " +
      "missing_reconciliation_evidence (warning), missing_consolidation_plan (warning)",
    "dissent ignored: blocked (deliberate=passed dissent=blocked decide=passed); issues: " +
      "dissent_not_captured (blocker), missing_reconciliation_evidence (warning), missing_consolidation_plan (warning)"
  ]);
  assert.deepEqual(plan.requiredMemberIds, ["lead"]);
  assert.deepEqual(plan.dissentMemberIds, ["critic"], "a critic's role carries dissent");
  assert.equal(plan.requireDissentCapture, true);
  assert.match(plan.planId, /^agent-society-session-/);
});
