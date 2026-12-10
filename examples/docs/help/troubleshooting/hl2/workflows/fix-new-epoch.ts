// Fix for "cannot replace failed with started": a failed epoch is final. Try again under a new
// epochId; the activities that succeeded in the failed epoch run again in the new one.
import {
  InMemoryOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

export async function main(bankUp: () => boolean) {
  const steps: OmegaDurableTaskStepDefinition[] = [{
    stepId: "charge",
    stepKind: "activity",
    input: { amountUsd: 42 },
    handler: ({ idempotencyKey }) => {
      if (!bankUp()) throw new Error("bank unavailable");
      return { result: { chargeId: `ch_${idempotencyKey.slice(5, 11)}` } };
    }
  }];
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const first = await runOmegaDurableTaskEpoch({ taskId: "pay-7", epochId: "attempt-1", steps, journal });
  if (first.status !== "failed") return first;
  const retry = { taskId: "pay-7", epochId: "attempt-2", steps, journal }; // (1)
  return runOmegaDurableTaskEpoch(retry);
}
