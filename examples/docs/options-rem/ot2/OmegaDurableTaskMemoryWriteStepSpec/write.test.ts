// The lease is reviewed before anything is written: another actor fails the holder and refs checks,
// and a leasePolicy that asks for cite fails the permissions check. A succeeded write replays, the
// record is stamped with its task, epoch, step and lease, and metadata lands on the journal record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./write.ts";

test("a memory_write step writes once, under its lease", async () => {
  const result = await main();
  assert.equal(result.first.status, "succeeded");
  assert.deepEqual(result.first.journalMetadata, {
    sequence: 1,
    source: "standup",
    memoryWriteProtocol: "omega-durable-task-memory-write/v0",
    leaseId: "lease-notes"
  });
  assert.equal(result.againReplayed, true, "the same epoch replays the write from the journal");
  assert.equal(result.intern, "failed: holder,refs");
  assert.equal(result.citeToo, "failed: permissions");
  assert.equal(result.records.length, 1, "the failed reviews wrote nothing");
  const record = result.records[0]!;
  assert.equal(record.content, "2.4.0 ships on Friday.");
  const stamp = record.stamp?.["omegaDurableTask"] as Record<string, unknown>;
  assert.equal(stamp["taskId"], "release");
  assert.equal(stamp["epochId"], "mon");
  assert.equal(stamp["stepId"], "remember");
  assert.equal(stamp["leaseId"], "lease-notes");
  assert.equal(stamp["protocol"], "omega-durable-task-memory-write/v0");
  assert.match(String(stamp["idempotencyKey"]), /^dtsk-[0-9a-f]+$/);
});
