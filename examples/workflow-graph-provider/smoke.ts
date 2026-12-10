import { runOmegaGraphWorkflowRuntimeSmoke } from "@omega/workflow-graph-provider";
import type { AgentSpec, AgentWorkflow } from "@omega/core";

const analyst: AgentSpec = {
  id: "analyst",
  name: "Analyst",
  instructions: "Analyze the input.",
  model: "echo"
};

const reviewer: AgentSpec = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Review the prior step.",
  model: "echo"
};

const workflow: AgentWorkflow = {
  id: "graph-review-flow",
  name: "Graph Review Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "analyst" } },
    { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-review", source: "draft", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

const result = await runOmegaGraphWorkflowRuntimeSmoke({
  workflow,
  agents: [analyst, reviewer]
});

console.log(JSON.stringify(result, null, 2));
