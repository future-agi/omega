// PlanOmegaDurableTaskRecoveryInput and ReplayOmegaDurableTaskEpochInput: read an epoch's journal.
// `at` is the planning clock that idle time is measured against; `planId` names the plan, else it
// is a hash of the plan without its clock; `expectedStepIds` lists the steps the epoch should have.
import {
  InMemoryOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch
} from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const record = { taskId: "export", epochId: "e7", stepKind: "compute" as const };
  await journal.save({ ...record, stepId: "fetch", idempotencyKey: "export:fetch",
    status: "succeeded", result: 120, updatedAt: "2026-09-25T10:00:00.000Z" });
  await journal.save({ ...record, stepId: "render", idempotencyKey: "export:render",
    status: "started", updatedAt: "2026-09-25T10:00:05.000Z" });
  const expectedStepIds = ["fetch", "render", "upload"];
  const input = { taskId: "export", epochId: "e7", journal, expectedStepIds };

  const soon = await planOmegaDurableTaskRecovery({
    ...input,
    at: "2026-09-25T10:01:00.000Z" // (1)
  });
  const later = await planOmegaDurableTaskRecovery({ ...input, at: "2026-09-25T10:30:00.000Z" });
  const named = await planOmegaDurableTaskRecovery({
    ...input,
    at: "2026-09-25T10:30:00.000Z",
    staleAfterMs: 3_600_000, // (2)
    planId: "export-e7-recovery",
    metadata: { host: "worker-3" }
  });
  const replay = await replayOmegaDurableTaskEpoch({
    ...input,
    at: "2026-09-25T10:30:00.000Z" // (3)
  });
  return { soon, later, named, replay };
}

if (process.argv[1] === import.meta.filename) await main();
