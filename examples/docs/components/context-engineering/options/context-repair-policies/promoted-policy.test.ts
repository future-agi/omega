// contextRepairPolicies' effect on a run: before the promotion the agent recalls its top record only;
// after it, the run recalls the reviewed context's two records, the model is shown both, and the
// run's context record cites the promoted policy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./promoted-policy.ts";

test("a promoted policy shapes the next run and its context record cites it", async () => {
  const exchanges = ["01", "02"].map((id) => replyExchange("openai:gpt-4o-mini", { id, text: "Seat 14A." }));
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.baseline.version.refs.length, 1);
  assert.equal(result.baseline.repairPolicy, undefined);
  assert.equal(result.policy.status, "promoted");
  // Bound to the capture it prefers: no org and no user, as these runs.
  assert.deepEqual(result.policy.binding, { orgId: null, contextRecordId: result.reviewed.id, boundAt: result.reviewed.capturedAt });
  assert.deepEqual(result.shaped.repairPolicy, {
    policyId: result.policy.policyId,
    policyRecordId: result.policy.id,
    version: result.policy.version,
    preferredContextRecordId: result.reviewed.id,
    missingRefs: 0
  });
  assert.deepEqual(
    result.shaped.version.refs.map((ref) => ref.id),
    result.reviewed.version.refs.map((ref) => ref.id)
  );
  assert.ok(!requests[0]!.view.system.includes("Ada prefers the aisle."));
  assert.ok(requests[1]!.view.system.includes("Seat 14A is free."));
  assert.ok(requests[1]!.view.system.includes("Ada prefers the aisle."));
});
