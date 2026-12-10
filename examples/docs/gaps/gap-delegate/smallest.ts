// Delegated work, smallest example: a lead plans coding lanes, each with the files it may write,
// and checks the plan before anything runs. Two lanes are disjoint; a third overlaps both and
// blocks the plan. Without it the plan passes and becomes mailbox deliveries, one per lane.
import {
  createOmegaDelegatedWorkDispatchPlan,
  evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts,
  omegaDelegatedWorkDispatchPlanToMailboxInputs
} from "@omega/core";

const lanes = [
  { id: "discount", worker: "agent:coder-1", writeScope: ["src/price.js", "test/price.js"] },
  { id: "currency", worker: "agent:coder-2", writeScope: ["src/format.js", "test/format.js"] },
  { id: "hotfix", worker: "agent:coder-3", writeScope: ["src"] }
];

export async function main() {
  const planFor = (chosen: typeof lanes) =>
    createOmegaDelegatedWorkDispatchPlan({
      planId: "shop-sprint",
      from: { id: "agent:lead", kind: "agent" },
      workItems: chosen.map((lane) => ({
        workItemId: lane.id,
        to: { id: lane.worker, kind: "subagent" as const },
        content: `Implement the ${lane.id} change.`,
        metadata: { worktreeScope: { writeScope: lane.writeScope } } // (1)
      }))
    });

  const all = evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(planFor(lanes)); // (2)
  console.log(`3 lanes: ${all.status}`);
  for (const conflict of all.conflicts) {
    const { leftOwnerId, rightOwnerId, overlappingPaths } = conflict;
    console.log(`  ${rightOwnerId} overlaps ${leftOwnerId}: ${overlappingPaths.join(", ")}`);
  }

  const plan = planFor(lanes.slice(0, 2));
  const check = evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(plan);
  const { deliveries } = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan); // (3)
  console.log(`2 lanes: ${check.status}`);
  for (const delivery of deliveries) {
    const { intent, to } = delivery.message;
    console.log(`  ${intent} to ${to.id}, ack ${delivery.requiresAck}`);
  }
  return { all, plan, check, deliveries };
}

if (process.argv[1] === import.meta.filename) await main();
