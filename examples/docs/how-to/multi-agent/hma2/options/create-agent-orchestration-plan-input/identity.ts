// Options example: CreateAgentOrchestrationPlanInput, the fields that name a plan and say who
// runs it: planId, createdAt, objective, conversationId, initiator and metadata.
import { createAgentOrchestrationPlan, type CreateAgentOrchestrationPlanInput } from "@omega/core";

const input: CreateAgentOrchestrationPlanInput = {
  objective: "Ship the 2.4.0 release notes.",
  participants: [
    { endpoint: { id: "agent:writer", kind: "agent" }, role: "owner", required: true },
    { endpoint: { id: "agent:lead", kind: "human" }, role: "operator", required: true }
  ],
  workItems: [{ id: "draft", title: "Draft", objective: "Draft.", ownerId: "agent:writer" }]
};
const createdAt = "2026-09-25T09:00:00.000Z";

export async function main() {
  const pinned = createAgentOrchestrationPlan({
    ...input,
    planId: "release-2-4-0", // (1)
    createdAt,
    conversationId: "thread-2-4-0", // (2)
    metadata: { team: "docs" }
  });
  const derived = createAgentOrchestrationPlan({ ...input, createdAt }); // (3)
  const startedByWriter = createAgentOrchestrationPlan({
    ...input,
    createdAt,
    initiator: { id: "agent:writer", kind: "agent" } // (4)
  });
  return { pinned, derived, startedByWriter };
}

if (process.argv[1] === import.meta.filename) await main();
