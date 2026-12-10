// Fan out and join: three edges leave `input`, so three lookups run in one superstep; three edges
// enter `brief`, so it runs once all three have finished and receives their outputs in edge order.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const lookup = (source: string, fact: string) =>
  tool({
    name: `search_${source}`,
    description: `Search ${source} for the question.`,
    inputSchema: { question: "string" },
    execute: () => ({ source, fact })
  });

const compileBrief = tool({
  name: "compile_brief",
  description: "Join the findings into one brief.",
  inputSchema: { inputs: "array" },
  execute: ({ inputs }: { inputs: { content: { source: string; fact: string } }[] }) =>
    inputs.map(({ content }) => `${content.source}: ${content.fact}`).join("\n")
});

export async function main() {
  const research = defineWorkflow({
    name: "Research brief",
    outputNodeId: "final",
    steps: [
      inputStep(),
      toolStep("docs", lookup("docs", "The export limit is 10,000 rows."), {
        arguments: { question: "{{input}}" }
      }),
      toolStep("tickets", lookup("tickets", "12 tickets asked for larger exports."), {
        arguments: { question: "{{input}}" }
      }),
      toolStep("changelog", lookup("changelog", "Streaming export shipped in 2.4."), {
        arguments: { question: "{{input}}" }
      }),
      toolStep("brief", compileBrief), // (1)
      outputStep("final", { inputFrom: "nodes.brief.content" })
    ],
    edges: [
      workflowEdge("input", "docs"),
      workflowEdge("input", "tickets"),
      workflowEdge("input", "changelog"),
      workflowEdge("docs", "brief"),
      workflowEdge("tickets", "brief"),
      workflowEdge("changelog", "brief"),
      workflowEdge("brief", "final")
    ]
  });

  const run = await createOmega().runWorkflow(research, "How large can a CSV export be?");
  const supersteps: string[][] = [];
  for (const step of run.steps) (supersteps[step.superstep] ??= []).push(step.nodeId);
  console.log(supersteps.map((nodes) => `[${nodes.join(", ")}]`).join(" "));
  console.log(run.output);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
