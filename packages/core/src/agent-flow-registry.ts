import type { AgentWorkflow, AgentWorkflowNode } from "./workflow.js";
import type { AgentSpec } from "./types.js";

// Internal compiler identities and admission checks, absent from public barrels. Validate against
// the runner's effective registry, not the app registrations captured at compilation.
// Copying a graph or its descriptors never grants the compiled-flow completion/input semantics.
export const compiledAgentFlows = new WeakMap<AgentWorkflow, (agents: ReadonlyMap<string, AgentSpec>) => void>();

// Only compiler-generated joins have this declaration-ordered predecessor mapping.
export const compiledAgentFlowFanIns = new WeakMap<AgentWorkflowNode, readonly {
  readonly nodeId: string;
  readonly agentId: string;
}[]>();
