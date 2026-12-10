// The waiting run shows up in the approval queue; answering it updates the same record (same id,
// status succeeded, a lineage entry), and the queue is empty afterwards.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workflowRunContinuations } from "@omega/core";
import { main } from "./run-store.ts";

test("a stored run is listed, approved and continued in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-workflow-store-"));
  try {
    const { queue, saved, remaining, all } = await main(join(dir, "workflow-runs.json"));

    assert.equal(queue.length, 1);
    assert.deepEqual(
      { approvalId: queue[0]!.approvalId, nodeId: queue[0]!.nodeId, reason: queue[0]!.reason },
      { approvalId: "manager-ok", nodeId: "manager", reason: "Discounts over 20% need a manager." }
    );
    assert.equal(saved.id, queue[0]!.runId, "the continuation keeps the run's id");
    assert.equal(saved.status, "succeeded");
    assert.deepEqual(saved.run.output, { approved: true });
    assert.equal(all.length, 1, "one record, not two");
    assert.deepEqual(remaining, []);
    const continuations = workflowRunContinuations(saved);
    assert.equal(continuations.length, 1);
    assert.equal(continuations[0]!.source, "manager-inbox");
    assert.notEqual(continuations[0]!.runId, saved.id, "the resumed run's own id is kept as lineage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
