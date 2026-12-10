// Options example: CreateAgentSocietySessionPlanInput, the fields that name a plan and are
// recorded on it: planId, createdAt, initiator, expectedEvidenceRefs, sourceRefs and metadata.
import {
  createAgentInteractionEvent,
  createAgentSocietySessionPlan,
  createAgentSocietySessionReceipt,
  createAgentTask,
  type InteractionTrace
} from "@omega/core";
import { at, lead, society, trace } from "./plan.ts";

export async function main() {
  const base = {
    society, topicId: "ship-2.4.0", question: "Ship 2.4.0 today?",
    objective: "Decide whether 2.4.0 ships.", createdAt: at
  };
  const derived = createAgentSocietySessionPlan(base); // (1)
  const recorded = createAgentSocietySessionPlan({ ...base, // (2)
    initiator: lead,
    expectedEvidenceRefs: ["release-notes:2.4.0"],
    sourceRefs: ["formed"],
    metadata: { release: "2.4.0" }
  });
  const named = createAgentSocietySessionPlan({ ...base, planId: "board-2.4.0" }); // (3)

  const docsTask = createAgentTask({ id: "task-docs", from: lead, to: { id: "agent:critic" },
    objective: "Update the docs", status: "failed", metadata: { planId: "board-2.4.0" } });
  const withTask: InteractionTrace = { ...trace, events: [...trace.events,
    createAgentInteractionEvent("agent.task.completed", { id: "docs-failed", timestamp: at,
      task: docsTask })] };
  const trusted = { "agent:vendor": ["a2a-card:vendor/signed"] };
  const verdict = (plan: typeof derived) =>
    createAgentSocietySessionReceipt({ plan, trace: withTask, generatedAt: at }).issues
      .map((issue) => issue.code).join(", ") || "ready";
  return {
    derivedId: derived.planId,
    sameInputSameId: createAgentSocietySessionPlan(base).planId === derived.planId,
    laterCreatedAt: createAgentSocietySessionPlan({ ...base,
      createdAt: "2026-09-25T10:05:00.000Z" }).planId !== derived.planId,
    recordedFieldsChangeTheId: recorded.planId !== derived.planId,
    recorded: { initiator: recorded.initiator, expected: recorded.expectedEvidenceRefs,
      sources: recorded.sourceRefs, metadata: recorded.metadata },
    expectedButAbsent: verdict(createAgentSocietySessionPlan({ ...base,
      expectedEvidenceRefs: ["release-notes:2.4.0"], remotePeerTrustEvidenceRefs: trusted })),
    derivedPlan: verdict(createAgentSocietySessionPlan({ ...base,
      remotePeerTrustEvidenceRefs: trusted })), // (4)
    namedPlan: verdict(createAgentSocietySessionPlan({ ...base, planId: "board-2.4.0",
      remotePeerTrustEvidenceRefs: trusted })),
    named: named.planId
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
