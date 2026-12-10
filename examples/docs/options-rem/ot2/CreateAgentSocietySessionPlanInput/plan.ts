// Options example: CreateAgentSocietySessionPlanInput. A session plan says what a society's
// session on one topic must show; createAgentSocietySessionReceipt checks a trace against it.
import {
  createAgentDeliberationContribution,
  createAgentInteractionEvent,
  createAgentSociety,
  createAgentSocietyDecision,
  createAgentSocietySessionPlan,
  createAgentSocietySessionReceipt,
  type AgentDeliberationStance,
  type AgentReference,
  type CreateAgentSocietySessionPlanInput,
  type InteractionTrace
} from "@omega/core";

export const at = "2026-09-25T10:00:00.000Z";
export const lead = { id: "agent:lead" };
const critic = { id: "agent:critic" };
const vendor = { id: "agent:vendor" };
export const society = createAgentSociety({
  id: "release-board",
  purpose: "Decide whether a release ships.",
  createdAt: at,
  members: [
    { endpoint: lead, role: "owner", required: true },
    { endpoint: critic, role: "critic" },
    { endpoint: vendor, role: "vendor-advisor" }
  ],
  policy: { decisionRule: "majority", requireDissentCapture: true }
});

// What the board did: all three spoke, the critic raised a concern, and the decision cites it.
const topic = { societyId: society.id, topicId: "ship-2.4.0", timestamp: at };
const said = (
  id: string, from: AgentReference, stance: AgentDeliberationStance, statement: string
) =>
  createAgentInteractionEvent("agent.society.deliberation", { id: `${id}-event`, timestamp: at,
    deliberation: createAgentDeliberationContribution({ ...topic, id, from, stance, statement }) });
export const trace: InteractionTrace = {
  id: "board-2.4.0",
  startedAt: at,
  endpoints: [{ id: vendor.id, kind: "remote_agent" }], // a peer reached over A2A
  events: [
    createAgentInteractionEvent("agent.society.formed", { id: "formed", timestamp: at, society }),
    said("support-1", lead, "support", "Ship it."),
    said("concern-1", critic, "concern", "The docs lag the code."),
    said("support-2", vendor, "support", "Our side is ready."),
    createAgentInteractionEvent("agent.society.decision", { id: "decided", timestamp: at,
      decision: createAgentSocietyDecision({ ...topic, question: "Ship 2.4.0 today?",
        status: "approved", decidedBy: lead, participantCount: 3, dissentRefs: ["concern-1"],
        evidenceRefs: ["ci:run/5120"], rationale: "The docs follow on Monday.",
        metadata: { memoryRefs: ["mem_release_notes"] } }) })
  ]
};

export function check(input: CreateAgentSocietySessionPlanInput) {
  const plan = createAgentSocietySessionPlan(input);
  const receipt = createAgentSocietySessionReceipt({ plan, trace, generatedAt: at });
  return {
    status: receipt.status,
    gates: receipt.gates.map((gate) => `${gate.phase} ${gate.status}`).join(", "),
    issues: receipt.issues.map((issue) => issue.code)
  };
}

export async function main() {
  const base: CreateAgentSocietySessionPlanInput = {
    society, // (1)
    topicId: "ship-2.4.0", // (2)
    question: "Ship 2.4.0 today?",
    objective: "Decide whether 2.4.0 ships.",
    createdAt: at
  };
  const plan = createAgentSocietySessionPlan(base);
  return {
    fromSociety: {
      required: plan.requiredMemberIds, optional: plan.optionalMemberIds,
      dissent: plan.dissentMemberIds, rule: plan.decisionRule
    },
    noTrustEvidence: check(base),
    trusted: check({ ...base, // (3)
      remotePeerTrustEvidenceRefs: { "agent:vendor": ["a2a-card:vendor/signed"] } }),
    twoPhases: check({ ...base, phases: ["deliberate", "decide"] }), // (4)
    otherTopic: check({ ...base, topicId: "ship-2.5.0" }).issues
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
