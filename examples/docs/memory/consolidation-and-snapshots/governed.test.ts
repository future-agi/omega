import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./governed.ts";

test("plan, reviewed receipt, rehearsal, dry run, apply and rollback", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plan, applied, rollback } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "plan: review_required, actions prune_memory, refresh_retrieval_index",
    "receipt: ready, rehearsal: ready",
    "dry run: ready, pruned 1, records 3",
    "apply: applied, records 2",
    "rollback: applied, records 3"
  ]);
  assert.equal(plan.gates.find((gate) => gate.name === "operator_review_required")?.status, "pending");
  assert.ok(applied.candidateBundle, "includeCandidateBundle carries the applied state");
  assert.equal(rollback.restoredRecordIds.length + rollback.revertedRecordIds.length > 0, true);
});

test("the option-example fixture holds a duplicate the plan proposes to prune", async () => {
  const { duplicateStore } = await import("./store-fixture.ts");
  const { plan, bundle } = await duplicateStore();
  assert.equal(bundle.records.length, 3);
  assert.deepEqual(plan.actions.map((action) => action.kind), ["prune_memory", "refresh_retrieval_index"]);
});
