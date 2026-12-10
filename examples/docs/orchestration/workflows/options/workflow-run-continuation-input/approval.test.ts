// The saved record keeps the original id and creation time, takes the resumed status and output,
// and records the approval, the extra metadata and a lineage entry with the given time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approval.ts";

test("continueWorkflowRunRecord writes the decision and lineage onto the record", async () => {
  const { record, saved } = await main();
  assert.equal(saved.id, record.id);
  assert.equal(saved.createdAt, record.createdAt);
  assert.equal(saved.status, "succeeded");
  const metadata = saved.metadata as Record<string, unknown>;
  assert.deepEqual(
    [metadata.approvalId, metadata.approved, metadata.reason, metadata.ticket, metadata.source],
    ["sign", true, "Legal OK.", "LEG-17", "legal-portal"]
  );
  const lineage = metadata.workflowRunLineage as { originalRunId: string; continuations: { at: string }[] };
  assert.equal(lineage.originalRunId, record.id);
  assert.equal(lineage.continuations[0]!.at, "2026-09-25T10:00:00.000Z");
  assert.deepEqual(saved.streamEvents.at(-1), { kind: "note", text: "approved in the legal portal" });
});
