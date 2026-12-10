// With no rollbackStore, the bundle on the apply receipt is enough: passed through rollbackBundles,
// it restores the store, and the restore is logged with the compensator's actor and metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bundles.ts";

test("rollbackBundles, actorAgentId and metadata on the memory-write compensator", async () => {
  const result = await main();
  assert.equal(result.written, 1);
  assert.equal(result.compensated, 1);
  assert.equal(result.left, 0, "the restore removed the record");
  assert.equal(result.restore.actorAgentId, "lead");
  assert.deepEqual(result.restore.metadata, {
    reason: "wrong release date",
    compensatedStepId: "remember",
    protocol: "omega-durable-task-memory-rollback/v0"
  });
  assert.equal(result.restore.ofTheWrite, true);
  assert.equal(result.reapplied, "failed: Durable memory_write step remember was already compensated "
    + "and cannot be re-applied under the same idempotency key.");
});
