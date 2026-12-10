// Options example: AgentOrchestrationWorkItemInput, the fields handed to whoever does the work:
// successCriteria, allowedTools, budget, priority and metadata.
import { createAgentOrchestrationPlan } from "@omega/core";

export async function main() {
  const plan = createAgentOrchestrationPlan({
    planId: "notes",
    createdAt: "2026-09-25T09:00:00.000Z",
    objective: "Ship the 2.4.0 release notes.",
    participants: [{ id: "agent:writer", kind: "agent" }],
    workItems: [
      {
        id: "draft",
        title: "Draft",
        objective: "Draft the notes.",
        ownerId: "agent:writer",
        successCriteria: ["Every merged PR is listed once."], // (1)
        allowedTools: ["read_file", "write_file"], // (2)
        budget: { maxModelCalls: 20, maxDurationMs: 600_000 },
        priority: "urgent", // (3)
        metadata: { jira: "DOC-240" } // (4)
      },
      { id: "tidy", title: "Tidy", objective: "Tidy.", ownerId: "agent:writer", priority: "low" }
    ]
  });
  return { plan };
}

if (process.argv[1] === import.meta.filename) await main();
