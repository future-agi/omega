// What a run preset of one entry can set: one concern, read from declarations only. The agent nodes of the
// entry's top-level graph (each with the model, instructions and tools its source gives it), the context
// schema the manifest declares, and the nodes the manifest declares configurable fields for. Nothing is
// inferred: an entry that declares no context schema takes no context, and a node with no declared fields
// has no gear. A declaration Studio cannot use is reported in words, never silently dropped.

import type { AgentSpec, AgentWorkflowNode, JsonObject } from "@omega/core";
import type { StudioPresetAgentOption, StudioPresetOptions } from "@omega/studio-protocol";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";

/** What a preset of `entry` can set. */
export function studioPresetOptions(entry: StudioProjectEntry, body: StudioEntryBody): StudioPresetOptions {
  const nodes = body.workflow?.nodes ?? [];
  const agents = nodes.filter((node) => node.kind === "agent").flatMap((node) => agentOption(node, body));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const declared = Object.entries(entry.presetDeclarations?.configurable ?? {});
  return {
    agents,
    ...(entry.kind === "bridge" && entry.framework === "langgraph" ? { bridgeConfigurable: true } : {}),
    contextSchema: entry.presetDeclarations?.contextSchema ?? null,
    nodes: declared.filter(([nodeId]) => nodeIds.has(nodeId)).map(([nodeId, schema]) => ({ nodeId, schema })),
    problems: declared.filter(([nodeId]) => !nodeIds.has(nodeId))
      .map(([nodeId]) => `configurable names node ${JSON.stringify(nodeId)}, which this entry's graph does not have`)
  };
}

/** The tools a preset may give an agent: the ones its source gives it, or (when it names none) the entry's tools. */
export function allowedTools(option: StudioPresetAgentOption, body: StudioEntryBody): readonly string[] {
  return option.tools ?? body.tools.map((tool) => tool.name);
}

/** The agent nodes a preset can change: not inline (a graph-carried agent is part of the graph). */
export function changeableAgents(options: StudioPresetOptions): StudioPresetAgentOption[] {
  return options.agents.filter((agent) => !agent.inline);
}

// The agent a node runs, resolved as core's runner does: an inline spec, an agentId, or the entry's only agent.
function agentOption(node: AgentWorkflowNode, body: StudioEntryBody): StudioPresetAgentOption[] {
  const config = (node.config ?? {}) as JsonObject;
  const inline = isSpec(config.agent) ? config.agent as unknown as AgentSpec : undefined;
  const known = body.agent === undefined ? body.agents : [body.agent, ...body.agents.filter((item) => item.id !== body.agent!.id)];
  const spec = inline ?? (typeof config.agentId === "string" ? known.find((item) => item.id === config.agentId) : known.length === 1 ? known[0] : undefined);
  if (spec === undefined) return [];
  return [{
    nodeId: node.id, agentId: spec.id, model: spec.model, instructions: spec.instructions,
    tools: Array.isArray(spec.tools) ? [...spec.tools] : null, inline: inline !== undefined
  }];
}

function isSpec(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  return typeof spec.id === "string" && typeof spec.model === "string" && typeof spec.instructions === "string";
}
