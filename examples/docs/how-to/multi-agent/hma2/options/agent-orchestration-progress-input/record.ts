// Options example: AgentOrchestrationProgressInput. Each call records one item's outcome as trace
// events; status, the reviewer and integrator ids and the learned memory decide what it clears.
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type AgentInteractionEvent
} from "@omega/core";

export const plan = createAgentOrchestrationPlan({
  planId: "fixes",
  createdAt: "2026-09-25T09:00:00.000Z",
  objective: "Fix two bugs before the release.",
  participants: [
    { endpoint: { id: "agent:lead", kind: "human" }, role: "operator", required: true },
    { endpoint: { id: "agent:fixer", kind: "agent" }, role: "owner", required: true },
    { endpoint: { id: "agent:qa", kind: "agent" }, role: "reviewer" }
  ],
  workItems: [
    { id: "crash", title: "Crash", objective: "Fix the crash.", ownerId: "agent:fixer",
      reviewerId: "agent:qa", expectedEvidence: ["pr/101"] },
    { id: "typo", title: "Typo", objective: "Fix the typo.", ownerId: "agent:fixer" }
  ]
});

export function issuesAfter(events: readonly AgentInteractionEvent[]) {
  const trace = createAgentOrchestrationTrace(plan);
  const all = [...trace.events, ...events];
  const receipt = createAgentOrchestrationReceipt({ plan, trace: { ...trace, events: all } });
  return receipt.issues.map((issue) => `${issue.code}:${issue.workItemId ?? ""}`);
}

export async function main() {
  const at = "2026-09-25T10:00:00.000Z";
  const crash = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "crash",
    status: "merged", // (1)
    evidenceRefs: ["pr/101"], // (2)
    learnedMemoryRefs: ["memory:crash-pattern"], // (3)
    timestamp: at
  });
  const typo = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "typo",
    status: "completed",
    reviewedById: "agent:qa", // (4)
    mergedById: "agent:lead",
    learnedMemoryRefs: ["memory:typo"],
    timestamp: at,
    metadata: { runId: "run-7" } // (5)
  });
  return { crash, typo, issues: issuesAfter([...crash, ...typo]) };
}

if (process.argv[1] === import.meta.filename) await main();
