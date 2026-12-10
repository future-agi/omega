// Options example: AgentOrchestrationLearningLoop. mode decides whether a merged item must also
// record what was learned; the other fields describe the loop and are carried on the plan.
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationScheduler,
  createAgentOrchestrationTrace,
  type AgentOrchestrationLearningLoop
} from "@omega/core";

type Loop = Partial<AgentOrchestrationLearningLoop>;

export async function cycle(learningLoop?: Loop, learned?: string[]) {
  const plan = createAgentOrchestrationPlan({
    planId: "notes",
    createdAt: "2026-09-25T09:00:00.000Z",
    objective: "Ship the 2.4.0 release notes.",
    participants: [{ id: "agent:writer", kind: "agent" }],
    workItems: [{ id: "draft", title: "Draft", objective: "Draft.", ownerId: "agent:writer" }],
    mergeStrategy: "owner_integrates",
    ...(learningLoop ? { learningLoop } : {})
  });
  const trace = createAgentOrchestrationTrace(plan);
  const merged = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "draft",
    status: "merged",
    ...(learned ? { learnedMemoryRefs: learned } : {}) // (1)
  });
  const events = [...trace.events, ...merged];
  const scheduler = createAgentOrchestrationScheduler({ plan, trace: { ...trace, events } });
  const result = await scheduler.runCycle();
  const gates = result.orchestrationReceipt.gates;
  const consolidate = gates.find((gate) => gate.phase === "consolidate");
  return { plan, status: result.status, receipt: result.orchestrationReceipt.status, consolidate };
}

export async function main() {
  return {
    defaults: await cycle(), // (2)
    learned: await cycle(undefined, ["memory:release-checklist"]),
    reviewQueue: await cycle({ mode: "review_queue" }), // (3)
    off: await cycle({ mode: "off" }),
    described: await cycle({
      mode: "consolidation_cycle",
      cadence: "nightly", // (4)
      memoryKinds: ["procedural"],
      rehearsalEvalRefs: ["evals/release-notes.json"],
      retentionPolicy: { keepDays: 90 },
      metadata: { owner: "docs" }
    }, ["memory:release-checklist"])
  };
}

if (process.argv[1] === import.meta.filename) await main();
