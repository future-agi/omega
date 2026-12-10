// CompensateOmegaDurableTaskEpochInput: undo a failed saga. When a later step fails, the plan asks
// for compensation; compensateOmegaDurableTaskEpoch calls your compensator for each succeeded step
// that has rollback references, newest first, and journals it as compensated.
import {
  InMemoryOmegaDurableTaskJournalStore,
  compensateOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch
} from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const task = { taskId: "trip-77", epochId: "booking-1", journal };
  const epoch = await runOmegaDurableTaskEpoch({
    ...task,
    steps: [
      { stepId: "flight", stepKind: "activity", handler: () => ({
        result: { pnr: "QX12" }, rollbackRefs: { rollbackBundleId: "cancel-flight:QX12" } }) },
      { stepId: "hotel", stepKind: "activity", handler: () => ({
        result: { booking: "H-5" }, rollbackRefs: { rollbackBundleId: "cancel-hotel:H-5" } }) },
      { stepId: "car", stepKind: "activity", handler: () => {
        throw new Error("no cars left at LIS");
      } }
    ]
  });
  const plan = await planOmegaDurableTaskRecovery({
    ...task,
    expectedStepIds: ["flight", "hotel", "car"]
  });

  const undone: string[] = [];
  const compensation = await compensateOmegaDurableTaskEpoch({
    ...task,
    compensate: (record) => { // (1)
      undone.push(record.rollbackRefs.rollbackBundleId!);
      return { cancelled: record.stepId };
    },
    at: "2026-09-25T10:00:00.000Z", // (2)
    metadata: { reason: "car step failed" }
  });
  const again = await compensateOmegaDurableTaskEpoch({ ...task, compensate: () => undefined });
  return { epoch, plan, undone, compensation, again };
}

if (process.argv[1] === import.meta.filename) await main();
