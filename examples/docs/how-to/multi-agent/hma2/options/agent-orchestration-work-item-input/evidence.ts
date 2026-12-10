// Options example: AgentOrchestrationWorkItemInput, the evidence an item must produce
// (expectedEvidence) and what it may read (contextRefs, memoryRefs, artifactRefs).
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type AgentOrchestrationWorkItemInput
} from "@omega/core";

export function missingEvidence(item: AgentOrchestrationWorkItemInput, produced?: string[]) {
  const plan = createAgentOrchestrationPlan({
    planId: "notes",
    createdAt: "2026-09-25T09:00:00.000Z",
    objective: "Ship the 2.4.0 release notes.",
    participants: [{ id: "agent:writer", kind: "agent" }],
    workItems: [item]
  });
  const trace = createAgentOrchestrationTrace(plan);
  const done = produced === undefined
    ? []
    : createAgentOrchestrationProgressEvents({
      plan,
      workItemId: item.id,
      status: "merged",
      evidenceRefs: produced
    });
  const receipt = createAgentOrchestrationReceipt({
    plan,
    trace: { ...trace, events: [...trace.events, ...done] }
  });
  const missing = receipt.issues.filter((issue) => issue.code === "expected_evidence_missing");
  return { plan, receipt, missing: missing.flatMap((issue) => issue.evidenceRefs ?? []) };
}

const draft = { id: "draft", title: "Draft", objective: "Draft.", ownerId: "agent:writer" };

export async function main() {
  const notes = { ...draft, expectedEvidence: ["notes/2.4.0.md"] }; // (1)
  return {
    notYet: missingEvidence(notes),
    produced: missingEvidence(notes, ["notes/2.4.0.md"]),
    withContext: missingEvidence({
      ...draft,
      contextRefs: ["CHANGELOG.md"], // (2)
      memoryRefs: ["memory:style-guide"],
      artifactRefs: ["notes/2.3.0.md"]
    }),
    selfSatisfied: missingEvidence({
      ...draft,
      expectedEvidence: ["notes/2.4.0.md"],
      artifactRefs: ["notes/2.4.0.md"] // (3)
    })
  };
}

if (process.argv[1] === import.meta.filename) await main();
