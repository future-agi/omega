// Options example: AgentOrchestrationParticipant. The full form sets a role and whether the
// participant is required; a bare endpoint is a required operator (a human) or owner (an agent).
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type InteractionTrace
} from "@omega/core";

export const plan = createAgentOrchestrationPlan({
  planId: "notes",
  createdAt: "2026-09-25T09:00:00.000Z",
  objective: "Ship the 2.4.0 release notes.",
  participants: [
    {
      endpoint: { id: "agent:writer", kind: "agent", name: "Writer" },
      role: "owner",
      required: true, // (1)
      capabilities: ["markdown"], // (2)
      maxParallelWorkItems: 1,
      metadata: { team: "docs" }
    },
    { endpoint: { id: "agent:steward", kind: "agent" }, role: "memory_steward" }, // (3)
    { id: "agent:lead", kind: "human" } // (4)
  ],
  workItems: [
    { id: "draft", title: "Draft", objective: "Draft the notes.", ownerId: "agent:writer" },
    { id: "announce", title: "Announce", objective: "Write the post.", ownerId: "agent:writer" }
  ]
});

// The orient gate reads the trace's endpoints: leave one participant out and see what blocks.
export function without(participantId: string) {
  const trace: InteractionTrace = createAgentOrchestrationTrace(plan);
  const endpoints = trace.endpoints.filter((endpoint) => endpoint.id !== participantId);
  const receipt = createAgentOrchestrationReceipt({ plan, trace: { ...trace, endpoints } });
  return receipt.issues.filter((issue) => issue.code === "missing_required_participant");
}

export async function main() {
  const learned = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "draft",
    status: "merged",
    learnedMemoryRefs: ["memory:style-guide-2.4"] // (5)
  });
  const missingWriter = without("agent:writer");
  const missingSteward = without("agent:steward");
  return { plan, learned, missingWriter, missingSteward };
}

if (process.argv[1] === import.meta.filename) await main();
