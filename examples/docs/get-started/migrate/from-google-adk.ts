// Migrate from Google ADK: the three workflow agents as Omega graphs. SequentialAgent becomes a team,
// ParallelAgent two branches and a join with a reducer, and LoopAgent a loop edge with an exit condition.
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineTeam,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowLoopEdge
} from "@omega/core";

const MODEL = "google:gemini-3.5-flash";
const llm = (id: string, name: string, instructions: string) =>
  agent({ id, name, instructions, model: MODEL, tools: [] });

// SequentialAgent: each agent runs after the one before it and is shown its answer.
const validator = llm("validator", "Validator", "Check the order. Reply valid or invalid.");
const processor = llm("processor", "Processor", "Work out the order total if the order is valid.");
const reporter = llm("reporter", "Reporter", "Report the result in one sentence.");

export const dataPipeline = defineTeam({
  name: "Data pipeline",
  agents: [validator, processor, reporter] // (1)
});

// ParallelAgent: two lookups in one superstep, then a join that appends what both returned.
const flights = tool({
  name: "fetch_flights",
  description: "Flights to a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => [`Flight to ${city}: 09:40`]
});
const hotels = tool({
  name: "fetch_hotels",
  description: "Hotels in a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => [`Hotel in ${city}: Casa Azul, 2 nights`]
});
const collect = tool({
  name: "collect",
  description: "Join the findings, one per line.",
  inputSchema: { content: "array" },
  execute: ({ content }: { content: string[] }) => content.join("\n")
});
const synthesizer = llm("synthesizer", "Synthesizer", "Plan the trip from the findings you are given.");
const gather = toolStep("gather", collect);

export const tripResearch = defineWorkflow({
  name: "Trip research",
  steps: [
    inputStep(),
    toolStep("flights", flights, { arguments: { city: "{{input.city}}" } }),
    toolStep("hotels", hotels, { arguments: { city: "{{input.city}}" } }),
    { ...gather, node: { ...gather.node, reduce: { content: "append" as const } } }, // (1)
    agentStep("synthesize", synthesizer, { input: "Findings:\n{{nodes.gather.content}}" }),
    outputStep("final", { inputFrom: "nodes.synthesize.content" })
  ],
  edges: [
    workflowEdge("input", "flights"), // (2)
    workflowEdge("input", "hotels"),
    workflowEdge("flights", "gather"),
    workflowEdge("hotels", "gather"),
    workflowEdge("gather", "synthesize"),
    workflowEdge("synthesize", "final")
  ]
});

// LoopAgent: draft and review again while the reviewer does not answer "pass", at most 5 passes.
const writer = llm("writer", "Writer", "Write a tagline; when there is feedback, write the next draft.");
const reviewer = llm("reviewer", "Reviewer", "Review the tagline. Reply pass when it is ready, else what to change.");

export const refinementLoop = defineWorkflow({
  name: "Refinement loop",
  steps: [
    inputStep("brief"),
    agentStep("draft", writer, { input: { brief: "{{input}}", feedback: "{{nodes.review.content}}" } }), // (1)
    agentStep("review", reviewer, { input: { draft: "{{nodes.draft.content}}" } }),
    outputStep("final", { input: { draft: "{{nodes.draft.content}}", verdict: "{{nodes.review.content}}" } })
  ],
  edges: [
    workflowEdge("brief", "draft"),
    workflowEdge("draft", "review"),
    workflowLoopEdge("review", "draft", {
      id: "refine",
      until: { path: "output.content", equals: "pass" }, // (2)
      maxPasses: 5
    }),
    workflowEdge("review", "final", { kind: "fallback" }) // (3)
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel(MODEL)] });
  const sequential = await app.runWorkflow(dataPipeline, "Order 1042: 3 notebooks at 4 EUR each.");
  const parallel = await app.runWorkflow(tripResearch, { city: "Lisbon" });
  const loop = await app.runWorkflow(refinementLoop, "A tagline for a note-taking app");
  for (const [name, run] of Object.entries({ sequential, parallel, loop })) {
    const supersteps: string[][] = [];
    for (const step of run.steps) (supersteps[step.superstep] ??= []).push(step.nodeId);
    console.log(`${name}: ${supersteps.map((nodes) => `[${nodes.join(", ")}]`).join(" ")}`);
    console.log(`${name} output: ${JSON.stringify(run.output)}`);
  }
  return { sequential, parallel, loop };
}

if (process.argv[1] === import.meta.filename) await main();
