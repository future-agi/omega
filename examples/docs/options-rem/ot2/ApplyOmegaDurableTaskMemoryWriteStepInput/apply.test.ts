// Outside an epoch the caller names and journals the step. The first call writes and returns the
// rollback bundle; the same call again replays from the journal; `at` is the lease review's time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./apply.ts";

test("applyOmegaDurableTaskMemoryWriteStep journals the write under the caller's identity", async () => {
  const result = await main();
  assert.equal(result.first.status, "succeeded");
  assert.equal(result.first.replayed, false);
  assert.match(result.first.key, /^dtsk-[0-9a-f]{24}$/, "the key is derived from task, epoch and step");
  assert.equal(result.first.bundle, true, "a fresh write returns its pre-write bundle");
  assert.equal(result.first.content, "2.4.0 ships on Friday.");
  assert.deepEqual(result.again, { status: "succeeded", replayed: true, bundle: false });
  assert.deepEqual(result.journal, {
    status: "succeeded",
    sequence: 3,
    input: { note: "the 2.4.0 release date" },
    updatedAt: "2026-09-25T09:00:00.000Z"
  });
  assert.equal(result.late, "failed: lease expired at 2026-09-25T18:00:00.000Z",
    "a failed review returns a failed receipt; it does not throw");
  assert.equal(result.blankTask, "Omega durable task requires a non-empty taskId.");
  assert.equal(result.records, 1, "the replay and the refused write added nothing");
});
