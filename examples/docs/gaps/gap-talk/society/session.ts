// Orchestration "Society formation and evolution", society sessions: a plan names the society, the
// question and the phases to check; a receipt checks a trace against it. Here a critic's concern
// is captured in one decision and ignored in another.
import {
  createAgentDeliberationContribution, createAgentInteractionEvent, createAgentSociety,
  createAgentSocietyDecision, createAgentSocietySessionPlan, createAgentSocietySessionReceipt,
  type InteractionTrace
} from "@omega/core";

export async function main() {
  const lead = { id: "lead", kind: "agent" as const };
  const critic = { id: "critic", kind: "agent" as const };
  const dev = { id: "dev", kind: "agent" as const };
  const society = createAgentSociety({
    id: "schema-review", purpose: "Approve schema changes",
    members: [
      { endpoint: lead, role: "owner", required: true },
      { endpoint: critic, role: "critic" }, // (1)
      { endpoint: dev, role: "engineer" }
    ],
    policy: { decisionRule: "majority", quorum: 2, requireDissentCapture: true }
  });
  const plan = createAgentSocietySessionPlan({ // (2)
    society, topicId: "drop-legacy-column", question: "Drop orders.legacy_total?",
    objective: "Decide before the 2.4 migration", phases: ["deliberate", "dissent", "decide"],
    createdAt: "2026-09-27T10:00:00.000Z"
  });
  const say = (from: typeof lead, stance: "support" | "concern", statement: string) =>
    createAgentDeliberationContribution({
      societyId: society.id, topicId: plan.topicId, from, stance, statement,
      timestamp: "2026-09-27T10:05:00.000Z"
    });
  const support = say(dev, "support", "No reads of legacy_total in 30 days of logs");
  const concern = say(critic, "concern", "The finance export still selects legacy_total");
  const owner = say(lead, "support", "Drop it after finance moves to total_cents");
  const decide = (dissentRefs: string[]) => createAgentSocietyDecision({
    societyId: society.id, topicId: plan.topicId, question: plan.question, status: "approved",
    rule: "majority", quorum: 2, participantCount: 3, eligibleCount: 3, decidedBy: lead,
    dissentRefs, timestamp: "2026-09-27T10:10:00.000Z"
  });
  const trace = (id: string, dissentRefs: string[]): InteractionTrace => ({
    id, startedAt: "2026-09-27T10:00:00.000Z", endpoints: [],
    events: [
      createAgentInteractionEvent("agent.society.formed", { society }),
      createAgentInteractionEvent("agent.society.deliberation", { deliberation: support }),
      createAgentInteractionEvent("agent.society.deliberation", { deliberation: concern }),
      createAgentInteractionEvent("agent.society.deliberation", { deliberation: owner }),
      createAgentInteractionEvent("agent.society.decision", { decision: decide(dissentRefs) })
    ]
  });

  for (const [name, dissentRefs] of [["captured", [concern.id]], ["ignored", []]] as const) {
    const receipt = createAgentSocietySessionReceipt({ // (3)
      plan, trace: trace(`review-${name}`, [...dissentRefs]),
      generatedAt: "2026-09-27T10:15:00.000Z"
    });
    const gates = receipt.gates.map((gate) => `${gate.phase}=${gate.status}`).join(" ");
    const issues = receipt.issues.map((issue) => `${issue.code} (${issue.severity})`).join(", ");
    console.log(`dissent ${name}: ${receipt.status} (${gates}); issues: ${issues}`);
  }
  return { plan };
}

if (process.argv[1] === import.meta.filename) await main();
