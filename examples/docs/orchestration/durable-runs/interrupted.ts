// A process dies in the middle of a step. The journal then holds that step as `started`, claimed by
// the dead driver. A recovery plan reads the journal and says what to do; a re-drive that takes the
// claim over (takeOverStepIds) replays what succeeded and runs the interrupted step again.
import {
  InMemoryOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

const STEP_IDS = ["charge", "ship"];

function checkout(carrier: "hangs" | "up"): OmegaDurableTaskStepDefinition[] {
  return [
    { stepId: "charge", stepKind: "activity", handler: () => ({ result: { chargeId: "CH-9" } }) },
    {
      stepId: "ship",
      stepKind: "activity",
      handler: async ({ idempotencyKey }) => {
        if (carrier === "hangs") await new Promise(() => {}); // stands in for a process killed here
        return { result: { trackingId: "TRK-1", requestKey: idempotencyKey } };
      }
    }
  ];
}

export async function crash(journal: OmegaDurableTaskJournalStore) {
  const steps = checkout("hangs");
  void runOmegaDurableTaskEpoch({ taskId: "order-A-1042", epochId: "e1", steps, journal });
  while ((await journal.list({ stepId: "ship" })).length === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  await crash(journal);
  const task = { taskId: "order-A-1042", epochId: "e1", journal };

  const receipt = await replayOmegaDurableTaskEpoch({ ...task, expectedStepIds: STEP_IDS }); // (1)
  const plan = await planOmegaDurableTaskRecovery({ ...task, expectedStepIds: STEP_IDS }); // (2)
  const knownDead = await planOmegaDurableTaskRecovery({
    ...task,
    expectedStepIds: STEP_IDS,
    staleAfterMs: 0 // (3)
  });
  const redriven = await runOmegaDurableTaskEpoch({ ...task, steps: checkout("up"), takeOverStepIds: knownDead.unsafeStartedStepIds }); // (4)

  console.log(`journal: ${receipt.steps.map((s) => `${s.stepId} ${s.status}`).join(", ")}`);
  console.log(`plan: ${plan.decision} (${plan.recoveryStatus}), next ${plan.nextStepId}`);
  console.log(`plan, process known dead: ${knownDead.decision} (${knownDead.recoveryStatus})`);
  const replayed = redriven.steps.map((s) => `${s.stepId} ${s.replayed ? "replayed" : "ran"}`);
  console.log(`re-drive: ${replayed.join(", ")}`);
  return { receipt, plan, knownDead, redriven };
}

if (process.argv[1] === import.meta.filename) await main();
