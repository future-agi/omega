// ApplyOmegaDurableTaskRecoveryPlanInput and DurableRunRecoveryActionSchedulerOptions: hand a
// plan's action to a port. DurableRunRecoveryActionScheduler turns it into a durable run;
// submitted paused, for a person. Applying the same plan again submits nothing.
import {
  DurableRunController,
  DurableRunRecoveryActionScheduler,
  InMemoryDurableRunStore,
  InMemoryOmegaDurableTaskJournalStore,
  applyOmegaDurableTaskRecoveryPlan,
  createOmega,
  planOmegaDurableTaskRecovery
} from "@omega/core";
import { crash } from "../../interrupted.ts";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  await crash(journal); // the ship step of order-A-1042 / e1 was interrupted

  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  const actions = new DurableRunRecoveryActionScheduler({ // (1)
    controller,
    resolveRun: (action) => ({
      agent: { id: "ops-review", name: "Ops review", instructions: "Check.", model: "echo" },
      input: { input: `Did order ${action.taskId} ship? Pending: ${action.pendingStepIds}` }
    })
  });

  const plan = await planOmegaDurableTaskRecovery({
    taskId: "order-A-1042",
    epochId: "e1",
    journal,
    expectedStepIds: ["charge", "ship"],
    staleAfterMs: 0
  });
  const first = await applyOmegaDurableTaskRecoveryPlan({
    plan,
    actions,
    metadata: { pager: "ops" } // (2)
  });
  const replanned = await planOmegaDurableTaskRecovery({ // (3)
    taskId: "order-A-1042",
    epochId: "e1",
    journal,
    expectedStepIds: ["charge", "ship"],
    staleAfterMs: 0
  });
  const second = await applyOmegaDurableTaskRecoveryPlan({ plan: replanned, actions });
  return { plan, replanned, first, second, runs: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
