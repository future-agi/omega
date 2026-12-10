// Check a graph before you run it. validateAgentWorkflow lists every issue with its severity;
// parseAgentWorkflow and assertAgentWorkflow throw on the first errors, as the runner does.
import { parseAgentWorkflow, validateAgentWorkflow } from "@omega/core";

export async function main() {
  const graph = {
    id: "loop",
    name: "Loop",
    nodes: [
      { id: "input", kind: "input" as const },
      { id: "route", kind: "decision" as const },
      { id: "draft", kind: "agent" as const, config: { agentId: "writer" } },
      { id: "notes", kind: "tool" as const, config: { tool: "save_notes" } }
    ],
    edges: [
      { id: "input-route", source: "input", target: "route" },
      { id: "route-draft", source: "route", target: "draft" },
      { id: "draft-route", source: "draft", target: "route" } // (1)
    ]
  };

  const issues = validateAgentWorkflow(graph); // (2)
  let thrown = "";
  try {
    parseAgentWorkflow(graph);
  } catch (error) {
    thrown = (error as Error).message;
  }
  const fixed = validateAgentWorkflow({ ...graph, edges: graph.edges.slice(0, 2) });
  return { issues, thrown, fixed };
}

if (process.argv[1] === import.meta.filename) await main();
