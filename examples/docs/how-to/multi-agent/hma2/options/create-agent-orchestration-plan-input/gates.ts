// Options example: CreateAgentOrchestrationPlanInput, the fields that decide what "done" means:
// phases, mergeStrategy and expectedEvidenceRefs. One item, owned by a fixer, with no reviewer, is
// recorded as completed (not merged); the receipt then says what still blocks the plan.
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type CreateAgentOrchestrationPlanInput
} from "@omega/core";

const input: CreateAgentOrchestrationPlanInput = {
  planId: "fix-flaky-test",
  createdAt: "2026-09-25T09:00:00.000Z",
  objective: "Fix the flaky checkout test.",
  participants: [
    { endpoint: { id: "agent:lead", kind: "human" }, role: "operator", required: true },
    { endpoint: { id: "agent:fixer", kind: "agent" }, role: "owner", required: true }
  ],
  workItems: [{ id: "fix", title: "Fix", objective: "Fix the test.", ownerId: "agent:fixer" }],
  learningLoop: { mode: "off" }
};

export function blockers(options: Partial<CreateAgentOrchestrationPlanInput>) {
  const plan = createAgentOrchestrationPlan({ ...input, ...options });
  const trace = createAgentOrchestrationTrace(plan);
  const done = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "fix",
    status: "completed"
  });
  const receipt = createAgentOrchestrationReceipt({
    plan,
    trace: { ...trace, events: [...trace.events, ...done] }
  });
  return { status: receipt.status, issues: receipt.issues.map((issue) => issue.code), receipt };
}

export async function main() {
  const noIntegrate = ["orient", "divide", "lease", "delegate", "synchronize"] as const;
  return {
    defaults: blockers({}), // (1)
    ownerIntegrates: blockers({ mergeStrategy: "owner_integrates" }), // (2)
    ownerNoMerge: blockers({ mergeStrategy: "owner_integrates", phases: [...noIntegrate] }), // (3)
    reviewPhaseDropped: blockers({ phases: [...noIntegrate] }), // (4)
    planLevelRef: blockers({
      mergeStrategy: "owner_integrates",
      phases: [...noIntegrate],
      expectedEvidenceRefs: ["ci/run-42"] // (5)
    })
  };
}

if (process.argv[1] === import.meta.filename) await main();
