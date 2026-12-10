// Handoffs and teams: review the communication in a trace. A team run records messages, delegated
// tasks and context leases; reviewCommunication scores them and says what is missing. The agents
// name no model, so they use the built-in echo model and this runs with no key.
import { agent, createOmega, defineTeam, InMemoryTraceSink } from "@omega/core";

export async function main() {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  const app = createOmega({ agents: [planner, writer], trace: new InMemoryTraceSink() }); // (1)
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer], handoff: "previous" });
  const run = await app.runWorkflow(team, "Write the 2.4.0 entry.");

  const review = await app.reviewCommunication(run.traceId); // (2)
  console.log(`status: ${review.status} (score ${review.score})`);
  for (const check of review.checks) console.log(`  ${check.id}: ${check.status}, ${check.detail}`);
  for (const action of review.actions) console.log(`action: ${action.id}`);
  return review;
}

if (process.argv[1] === import.meta.filename) await main();
