// Shared by the OmegaCommunicationReviewOptions examples: an app with a listable trace sink that
// has run the two-agent team twice, so it holds two traces.
import { agent, createOmega, defineTeam, InMemoryTraceSink } from "@omega/core";

export async function appWithTwoTeamRuns() {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  const app = createOmega({ agents: [planner, writer], trace: new InMemoryTraceSink() });
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer], handoff: "previous" });
  const first = await app.runWorkflow(team, "Write the 2.4.0 entry.");
  const second = await app.runWorkflow(team, "Write the 2.4.1 entry.");
  return { app, traceIds: [first.traceId, second.traceId] as [string, string] };
}
