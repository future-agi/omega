// Options example: AgentOrchestrationSchedulerInput, a society that must also agree before a ready
// plan is dispatched: society, societySessionPlan and societyTrace.
import {
  createAgentDeliberationContribution,
  createAgentInteractionEvent,
  createAgentOrchestrationScheduler,
  createAgentSociety,
  createAgentSocietyDecision,
  createAgentSocietySessionPlan,
  type InteractionTrace
} from "@omega/core";
import { finishedTrace, plan } from "./mailbox.ts";

const at = "2026-09-25T10:30:00.000Z";
const lead = { id: "agent:lead", kind: "human" as const };
const critic = { id: "agent:critic", kind: "agent" as const };

export const society = createAgentSociety({
  id: "release-board",
  purpose: "Decide whether a release ships.",
  members: [
    { endpoint: lead, role: "operator", required: true },
    { endpoint: critic, role: "critic" } // (1)
  ],
  createdAt: at
});

export const societySessionPlan = createAgentSocietySessionPlan({ // (2)
  society,
  topicId: "ship-2.4.0",
  question: "Ship 2.4.0 today?",
  objective: plan.objective,
  createdAt: at
});

// What the board did: it formed, both members spoke, and the lead decided, noting the dissent.
const topic = { societyId: society.id, topicId: "ship-2.4.0", timestamp: at };
const concern = createAgentDeliberationContribution({
  ...topic, id: "concern-1", from: critic, stance: "concern", statement: "The docs lag the code."
});
export const societyTrace: InteractionTrace = { // (3)
  id: "board-2.4.0",
  endpoints: [],
  startedAt: at,
  events: [
    createAgentInteractionEvent("agent.society.formed", { id: "formed", society, timestamp: at }),
    createAgentInteractionEvent("agent.society.deliberation", {
      id: "support",
      timestamp: at,
      deliberation: createAgentDeliberationContribution({
        ...topic, id: "support-1", from: lead, stance: "support", statement: "Ship it."
      })
    }),
    createAgentInteractionEvent("agent.society.deliberation", {
      id: "concern",
      timestamp: at,
      deliberation: concern
    }),
    createAgentInteractionEvent("agent.society.decision", {
      id: "decided",
      timestamp: at,
      decision: createAgentSocietyDecision({
        ...topic, question: "Ship 2.4.0 today?", status: "approved", decidedBy: lead,
        participantCount: 2, dissentRefs: ["concern-1"]
      })
    })
  ]
};

export async function main() {
  const trace = finishedTrace();
  const agreed = await createAgentOrchestrationScheduler({
    plan,
    trace,
    society,
    societySessionPlan,
    societyTrace
  }).runCycle();
  const noDeliberation = await createAgentOrchestrationScheduler({ plan, trace, society })
    .runCycle(); // (4)
  return { agreed, noDeliberation };
}

if (process.argv[1] === import.meta.filename) await main();
