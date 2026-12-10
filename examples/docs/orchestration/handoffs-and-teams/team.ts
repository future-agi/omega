// Handoffs and teams: a team. defineTeam turns a fixed list of agents into a workflow graph, and
// each agent after the first receives the previous agent's answer as its input.
import { agent, createOmega, createProviderFromModel, defineTeam } from "@omega/core";

export async function main() {
  const planner = agent({
    id: "planner",
    name: "Planner",
    instructions: "List the facts a changelog entry needs, one per line.",
    model: "openai:gpt-4o-mini",
    tools: []
  });
  const writer = agent({
    id: "writer",
    name: "Writer",
    instructions: "Write a one-line changelog entry from the facts you are given.",
    model: "openai:gpt-4o-mini",
    tools: []
  });
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer], handoff: "previous" }); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [planner, writer] // (2)
  });

  const run = await app.runWorkflow(team, "Release 2.4.0 fixes the retry loop in upload()."); // (3)
  for (const step of run.steps) {
    console.log(`${step.nodeId} (superstep ${step.superstep}): ${step.status}`);
  }
  console.log(`status: ${run.status}`);
  console.log(`output: ${JSON.stringify(run.output)}`);
  return { team, run };
}

if (process.argv[1] === import.meta.filename) await main();
