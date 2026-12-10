// Handoffs and teams: check a team run against a team protocol. The protocol's fields become
// workflow eval judges; evaluateWorkflow runs the team and scores its trace with them. The agents
// name no model, so they use the built-in echo model and the check runs with no key. teamProtocol
// is the protocol the team itself is defined under (its default when omitted).
import {
  agent,
  createOmega,
  defineTeam,
  InMemoryTraceSink,
  teamProtocol,
  withWorkflowCommunicationOptimizationProfile,
  type HandoffRoutePolicy,
  type OmegaTeamProtocolInput
} from "@omega/core";

export async function evaluateProtocol(
  protocol: OmegaTeamProtocolInput,
  handoffPolicies: HandoffRoutePolicy[] = [],
  teamProtocolInput?: OmegaTeamProtocolInput
) {
  const planner = agent({
    id: "planner",
    name: "Planner",
    instructions: "Plan.",
    tools: [],
    handoffPolicies
  });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  const app = createOmega({ agents: [planner, writer], trace: new InMemoryTraceSink() }); // (1)
  const team = defineTeam({
    name: "Changelog team",
    agents: [planner, writer], handoff: "previous",
    ...(teamProtocolInput !== undefined ? { protocol: teamProtocolInput } : {})
  });

  const suite = withWorkflowCommunicationOptimizationProfile( // (2)
    { id: "team-protocol", cases: [{ id: "changelog", input: "Write the 2.4.0 entry." }] },
    teamProtocol(protocol)
  );
  const result = await app.evaluateWorkflow(team, suite); // (3)
  return result.caseResults[0]!.judgeResults.map(
    (judge) => `${judge.id}: ${judge.passed ? "pass" : "FAIL"} (${judge.score.toFixed(2)})`
  );
}

export async function main() {
  const lines = await evaluateProtocol("handoff-review");
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
