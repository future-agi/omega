// The workflow of the upgrade pair in this directory: one approval, `ship`, then the output.
import type { AgentWorkflow } from "@omega/core";

export const shipWorkflow: AgentWorkflow = {
  id: "ship",
  name: "Ship a release",
  entryNodeIds: ["input"],
  outputNodeId: "done",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship", reason: "Ship 2.4?" } },
    { id: "done", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-done", source: "gate", target: "done" }
  ]
};
