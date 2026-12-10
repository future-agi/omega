// Options example: CreateAgentOrchestrationReceiptInput. A receipt checks a plan against a trace:
// receiptId and generatedAt pin it, metadata travels on it, and evidenceRefs adds refs that count as
// observed whatever the trace says.
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace
} from "@omega/core";

export const plan = createAgentOrchestrationPlan({
  planId: "notes",
  createdAt: "2026-09-25T09:00:00.000Z",
  objective: "Ship the 2.4.0 release notes.",
  participants: [{ id: "agent:writer", kind: "agent" }],
  workItems: [{
    id: "draft",
    title: "Draft",
    objective: "Draft the notes.",
    ownerId: "agent:writer",
    expectedEvidence: ["notes/2.4.0.md"]
  }],
  mergeStrategy: "owner_integrates",
  learningLoop: { mode: "off" }
});

export async function main() {
  const trace = createAgentOrchestrationTrace(plan); // (1)
  const pinned = createAgentOrchestrationReceipt({
    plan,
    trace,
    receiptId: "notes-check-1", // (2)
    generatedAt: "2026-09-25T12:00:00.000Z",
    metadata: { ciRun: "run-42" } // (3)
  });
  const vouched = createAgentOrchestrationReceipt({
    plan,
    trace,
    evidenceRefs: ["notes/2.4.0.md"] // (4)
  });
  return { trace, pinned, vouched };
}
