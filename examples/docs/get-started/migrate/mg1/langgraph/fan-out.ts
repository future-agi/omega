// Parallel branches and a join, the part of LangGraph's Send pattern a workflow can express: two
// edges leave one step, so both lookups run in the same superstep, and the step both edges enter
// runs once they have finished, with their outputs in edge order.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const weather = tool({
  name: "get_weather",
  description: "Today's weather for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => `${city}: sunny, 24 degrees`
});
const events = tool({
  name: "get_events",
  description: "Tonight's events in a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => `${city}: fado at 21:00`
});
const combine = tool({
  name: "combine",
  description: "Join the findings.",
  inputSchema: { inputs: "array" },
  execute: ({ inputs }: { inputs: { content: string }[] }) => // (1)
    inputs.map((input) => input.content).join(" | ")
});

export const tripPlan = defineWorkflow({
  name: "Trip plan",
  outputNodeId: "final",
  steps: [
    inputStep(),
    toolStep("weather", weather, { arguments: { city: "{{input.city}}" } }),
    toolStep("events", events, { arguments: { city: "{{input.city}}" } }),
    toolStep("plan", combine),
    outputStep("final", { inputFrom: "nodes.plan.content" })
  ],
  edges: [
    workflowEdge("input", "weather"), // (2)
    workflowEdge("input", "events"),
    workflowEdge("weather", "plan"), // (3)
    workflowEdge("events", "plan"),
    workflowEdge("plan", "final")
  ]
});

export async function main() {
  const run = await createOmega().runWorkflow(tripPlan, { city: "Lisbon" });
  const supersteps: string[][] = [];
  for (const step of run.steps) (supersteps[step.superstep] ??= []).push(step.nodeId);
  console.log(supersteps.map((nodes) => `[${nodes.join(", ")}]`).join(" ")); // (4)
  console.log(run.output);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
