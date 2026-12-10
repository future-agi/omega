// consolidation writes through an approved receipt (a mem_durable_ record, the receipt saved when a
// receiptStore is given, the step's own review evidence added, the reviewer defaulting to the actor,
// then the lease issuer); requireEvalEvidence holds the write until evalEvidenceRefs are given; the
// two rehearsal switches are met by the step itself; enabled: false writes directly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./consolidation.ts";

test("what each consolidation option changes", async () => {
  const result = await main();
  assert.equal(result.reviewed.status, "succeeded");
  assert.match(String(result.reviewed.recordId), /^mem_durable_[0-9a-f]{24}$/);
  assert.equal(result.reviewed.reviewerId, "writer", "no reviewerId: the actor agent reviews");
  assert.deepEqual(result.reviewed.reviewEvidenceRefs, [
    "review:standup",
    "context-lease:lease-notes",
    "durable-task-step:release:mon:remember"
  ]);
  assert.equal(result.reviewed.ticket, "OPS-7");
  assert.equal(result.reviewed.saved, 1, "only the write given a receiptStore saved its receipt");
  assert.equal(result.held, "failed: receipt held, apply blocked");
  assert.equal(result.evaluated, "succeeded: reviewer lead", "no actor either: the lease issuer reviews");
  assert.equal(result.strict, "succeeded");
  assert.equal(result.off.status, "succeeded");
  assert.match(String(result.off.recordId), /^mem_(?!durable_)/, "a direct put, not a consolidation");
  assert.equal(result.off.consolidated, false);
  assert.deepEqual([...result.records].sort(), [
    "Noted on fri.", "Noted on mon.", "Noted on thu.", "Noted on wed."
  ], "the held write on tue wrote nothing");
});
