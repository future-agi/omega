// Tutorial "Build a research assistant", step 2: split the question into parts and research
// the parts at the same time. A workflow runs one researcher per part in one superstep, then a
// join step merges their findings.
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
  workflowEdge,
  type OmegaAgent,
  type ToolDefinition
} from "@future-agi/omega-core";
import { QUESTION, liveWeb, researchTools } from "./01-researcher.ts";

export const PARTS: Readonly<Record<string, string>> = {
  writers: "How many processes can write to one SQLite database at the same time?",
  locking: "What happens to a SQLite writer that finds the database locked?"
};

export function researcher(id: string, part: string, model: string, tools: ToolDefinition[]) {
  return agent({
    id,
    name: `Researcher (${id})`,
    instructions:
      `You research one part of a larger question: ${part} Search the web, read the best ` +
      "page, then answer in two sentences with its URL.",
    model,
    tools // (1)
  });
}

export const mergeFindings = tool({
  name: "merge_findings",
  description: "Merge the researchers' findings into one list.",
  inputSchema: { inputs: { type: "array", items: { type: "object" } } },
  execute: ({ inputs }: { inputs: { agentId: string; content: string }[] }) =>
    inputs.map((branch) => `${branch.agentId}: ${branch.content}`) // (2)
});

export function researchWorkflow(researchers: readonly OmegaAgent[]) {
  const ids = researchers.map((each) => each.spec.id);
  return defineWorkflow({
    name: "Research fan-out",
    outputNodeId: "final",
    steps: [
      inputStep(),
      ...researchers.map((each) => agentStep(each.spec.id, each)),
      toolStep("findings", mergeFindings),
      outputStep("final", { inputFrom: "nodes.findings.content" })
    ],
    edges: [
      ...ids.map((id) => workflowEdge("input", id)), // (3)
      ...ids.map((id) => workflowEdge(id, "findings")), // (4)
      workflowEdge("findings", "final")
    ]
  });
}

export async function main(model = "openai:gpt-6-luna", web = liveWeb()) {
  const tools = researchTools(web);
  const researchers = Object.entries(PARTS).map(([id, part]) => researcher(id, part, model, tools));
  const app = createOmega({ providers: [createProviderFromModel(model)], toolConcurrency: 4 });
  const run = await app.runWorkflow(researchWorkflow(researchers), QUESTION);

  const supersteps: string[][] = [];
  for (const step of run.steps) (supersteps[step.superstep] ??= []).push(step.nodeId);
  supersteps.forEach((nodes, index) => console.log(`superstep ${index}: ${nodes.join(", ")}`));
  for (const finding of run.output as string[]) console.log(finding);
  return run;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
