// How-to "Fan out research": two researcher agents and a fact lookup work on one question at the
// same time, and a join step merges what they found into one brief. Step 1 is the researchers,
// step 2 the lookup and the join, step 3 the graph, step 4 the run.
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export const advocate = agent({
  id: "advocate",
  name: "Advocate",
  instructions: "Argue for the proposal in the question, in at most two sentences.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const skeptic = agent({
  id: "skeptic",
  name: "Skeptic",
  instructions: "Argue against the proposal in the question, in at most two sentences.",
  model: "openai:gpt-4o-mini",
  tools: []
});

// Step 2: the lookup and the join are plain tools, called with no model in between.
const FACT_SHEET: Record<string, string[]> = {
  sqlite: ["SQLite allows one writer at a time per database file."],
  redis: ["Redis keeps its data in memory and persists it with snapshots."]
};
export const lookupFacts = tool({
  name: "lookup_facts",
  description: "Facts from the team's fact sheet about the technologies a question names.",
  inputSchema: { question: "string" },
  execute: ({ question }: { question: string }) => ({
    facts: Object.keys(FACT_SHEET)
      .filter((topic) => question.toLowerCase().includes(topic))
      .flatMap((topic) => FACT_SHEET[topic]!)
  })
});
export const compileBrief = tool({
  name: "compile_brief",
  description: "Merge the two positions and the facts into one brief.",
  inputSchema: { pro: "string", con: "string", facts: "array" },
  execute: ({ pro, con, facts }: { pro: string; con: string; facts: string[] }) => ({
    brief: [`For: ${pro}`, `Against: ${con}`, ...facts.map((fact) => `Fact: ${fact}`)].join("\n")
  })
});

// Step 3: the graph. Three edges leave `input`; three edges enter `brief`.
export const research = defineWorkflow({
  name: "Research brief",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("advocate", advocate),
    agentStep("skeptic", skeptic),
    toolStep("facts", lookupFacts, { arguments: { question: "{{input}}" } }), // (1)
    toolStep("brief", compileBrief, {
      arguments: {
        pro: "{{nodes.advocate.content}}", // (2)
        con: "{{nodes.skeptic.content}}",
        facts: "{{nodes.facts.content.facts}}"
      }
    }),
    outputStep("final", { inputFrom: "nodes.brief.content.brief" })
  ],
  edges: [
    workflowEdge("input", "advocate"),
    workflowEdge("input", "skeptic"),
    workflowEdge("input", "facts"),
    workflowEdge("advocate", "brief"), // (3)
    workflowEdge("skeptic", "brief"),
    workflowEdge("facts", "brief"),
    workflowEdge("brief", "final")
  ]
});

// Step 4: run it.
export async function main(question = "Should our job queue move from Redis to SQLite?") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(research, question); // (1)
  const rounds: string[][] = [];
  for (const step of run.steps) (rounds[step.superstep] ??= []).push(step.nodeId);
  rounds.forEach((nodes, index) => console.log(`superstep ${index}: ${nodes.join(", ")}`));
  console.log(`status: ${run.status}`);
  console.log(typeof run.output === "string" ? run.output : JSON.stringify(run.output)); // (2)
  return run;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
