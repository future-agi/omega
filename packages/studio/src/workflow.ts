import { parseAgentWorkflow, type AgentWorkflow } from "@omega/core";
import { graphFromWorkflow, parseStudioGraph } from "@omega/studio-protocol";

/** Validate JSON transport shapes as well as the core runner's graph semantics. */
export function parseStudioWorkflow(value: unknown): AgentWorkflow {
  const workflow = parseAgentWorkflow(value);
  parseStudioGraph(graphFromWorkflow(workflow));
  return workflow;
}
