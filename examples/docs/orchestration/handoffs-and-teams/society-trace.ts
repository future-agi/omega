// Team protocols: score the society checks over a run whose trace holds a society's records. A team
// run records none, so the host writes them to the run's trace: the society that formed, two
// contributions to its discussion, and its decision.
import {
  agent,
  agentDeliberationContributionToJson,
  agentSocietyDecisionToJson,
  agentSocietyToJson,
  createAgentDeliberationContribution,
  createAgentSociety,
  createAgentSocietyDecision,
  createOmega,
  defineTeam,
  evaluateWorkflowJudge,
  InMemoryTraceSink,
  teamProtocol,
  workflowCommunicationOptimizationJudges,
  type CreateAgentDeliberationContributionInput,
  type CreateAgentSocietyDecisionInput,
  type CreateAgentSocietyInput,
  type JsonObject,
  type OmegaTeamProtocolInput,
  type WorkflowEvalJudgeSpec
} from "@omega/core";

export const member = (agentId: string) =>
  ({ id: `agent:${agentId}`, kind: "agent" as const, agentId });
const AT = "2026-09-25T09:00:00.000Z";

export interface Council {
  society: CreateAgentSocietyInput;
  contributions: CreateAgentDeliberationContributionInput[];
  decision: CreateAgentSocietyDecisionInput;
}

/** A release council: three members, a concern and an answer to it, and an approved decision. */
export function council(): Council {
  return {
    society: {
      id: "release-council",
      purpose: "Decide whether 2.4.0 ships with the new upload retry.",
      members: [
        { endpoint: member("planner"), role: "owner", required: true },
        { endpoint: member("writer"), role: "reviewer" },
        { endpoint: member("critic"), role: "dissent", required: true }
      ],
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true },
      createdAt: AT
    },
    contributions: [
      {
        id: "concern-rollback",
        societyId: "release-council",
        topicId: "ship-2.4.0",
        from: member("critic"),
        stance: "concern",
        statement: "Shipping needs a tested rollback.",
        evidenceRefs: ["ci:run/5120"],
        timestamp: AT
      },
      {
        id: "support-rollback",
        societyId: "release-council",
        topicId: "ship-2.4.0",
        from: member("planner"),
        stance: "support",
        statement: "The rollback test passed in run 5120.",
        traceRefs: ["ci:run/5120"],
        timestamp: AT
      }
    ],
    decision: {
      id: "ship-decision",
      societyId: "release-council",
      topicId: "ship-2.4.0",
      question: "Ship 2.4.0?",
      status: "approved",
      rule: "quorum",
      rationale: "Quorum reached after the rollback concern was answered.",
      quorum: 2,
      participantCount: 3,
      eligibleCount: 3,
      dissentRefs: ["concern-rollback"],
      evidenceRefs: ["ci:run/5120", "concern-rollback"],
      votes: [
        { voter: member("planner"), stance: "support" },
        { voter: member("writer"), stance: "support" },
        { voter: member("critic"), stance: "concern", evidenceRefs: ["concern-rollback"] }
      ],
      metadata: { consolidationRefs: ["release-protocol-v3"] },
      timestamp: AT
    }
  };
}

/** The records, as trace event kinds and their data. */
export function societyRecords(input: Council = council()): [string, JsonObject][] {
  const society = createAgentSociety(input.society);
  const contributions = input.contributions.map(createAgentDeliberationContribution);
  const decision = createAgentSocietyDecision(input.decision);
  return [
    ["agent.society.formed", { society: agentSocietyToJson(society) }],
    ...contributions.map((contribution): [string, JsonObject] => [
      "agent.society.deliberation",
      { deliberation: agentDeliberationContributionToJson(contribution) }
    ]),
    ["agent.society.decision", { decision: agentSocietyDecisionToJson(decision) }]
  ];
}

/** Runs the two-agent team, writes the records to its trace, and scores each judge spec. */
export async function judgeOnSociety(
  specs: readonly WorkflowEvalJudgeSpec[],
  input: Council = council()
) {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  const trace = new InMemoryTraceSink();
  const app = createOmega({ agents: [planner, writer], trace });
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer], handoff: "previous" });
  const output = await app.runWorkflow(team, "Write the 2.4.0 entry.");
  for (const [index, [kind, data]] of societyRecords(input).entries()) {
    await trace.record({
      id: `society-${index + 1}`,
      traceId: output.traceId,
      runId: output.id,
      kind: kind as Parameters<InMemoryTraceSink["record"]>[0]["kind"],
      timestamp: AT,
      data
    });
  }
  const events = trace.events.filter((event) => event.traceId === output.traceId);
  return specs.map((spec) => evaluateWorkflowJudge(spec, team, output, events));
}

/** Scores a team protocol's judges on the run with the society's records. */
export async function scoreOnSociety(protocol: OmegaTeamProtocolInput, input: Council = council()) {
  const judges = workflowCommunicationOptimizationJudges(teamProtocol(protocol));
  const results = await judgeOnSociety(judges, input);
  return results.map((result) =>
    `${result.id}: ${result.passed ? "pass" : "FAIL"} (${result.score.toFixed(2)})`);
}
