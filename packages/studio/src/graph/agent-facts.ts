// What a workflow's agent node runs on, for the map's card before a run (STUDIO-10X §6.5 line 2: "gemini-3.5-flash ·
// 3 tools"; G10, "new S in the graph response"). A workflow's agent step declares only its agent's id (or the agent
// inline); this reads the agent's model and tool names from the agent the entry carries. Nothing is inferred: a node
// whose agent the entry does not carry, or whose config already states them, is left as it is.
//
// Not wired yet (lane U3 hands it to the integrator): the graph document promises a node's `config` is exactly what the
// module declared (packages/studio/e2e/project-manifest.test.ts) and `StudioGraphNode` admits no other field, so the
// facts need a place in the protocol first (lane L1). Then one call in projection.ts `projectWorkflow` applies it.

import type { AgentSpec } from "@omega/core";
import type { JsonObject, StudioGraphNode } from "@omega/studio-protocol";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The model and tool names of the agent an agent node runs: its id's agent, else the one declared inline. */
function agentOf(config: JsonObject, agents: ReadonlyMap<string, AgentSpec>): { readonly model: string; readonly tools: readonly string[] } | undefined {
  const spec: unknown = Object.hasOwn(config, "agentId") && typeof config.agentId === "string" ? agents.get(config.agentId) : config.agent;
  if (!isObject(spec) || typeof spec.model !== "string") return undefined;
  const tools = Array.isArray(spec.tools) ? spec.tools.filter((tool): tool is string => typeof tool === "string") : [];
  return { model: spec.model, tools };
}

/** The nodes with each agent node's config naming its agent's `model` and `tools` (only where both are unknown). */
export function withAgentFacts(nodes: readonly StudioGraphNode[], agents: ReadonlyMap<string, AgentSpec>): StudioGraphNode[] {
  return nodes.map((node) => {
    if (node.kind !== "agent" || node.config === null || "model" in node.config || "tools" in node.config) return node;
    const facts = agentOf(node.config, agents);
    return facts === undefined ? node : { ...node, config: { ...node.config, model: facts.model, tools: [...facts.tools] } };
  });
}
