// Fingerprints of what an entry declares: sha256 over core's canonical JSON. They change exactly when the
// declaration changes (a node, an edge, a condition, a child graph, a carried agent or tool declaration),
// and nothing else goes in: no path, time or process detail, so two starts on the same code agree.

import { createHash } from "node:crypto";
import { canonicalJson, type AgentSpec, type AgentWorkflow, type AgentWorkflowNode } from "@omega/core";
import type { StudioEntryBody, StudioToolDeclaration } from "../project/types.js";

export function studioFingerprint(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

/** The whole declaration of an entry. */
export function entryFingerprint(kind: string, body: StudioEntryBody): string {
  return studioFingerprint({
    kind,
    workflow: body.workflow ?? null,
    agent: body.agent ?? null,
    agents: sortedBy(body.agents, (agent) => agent.id),
    tools: sortedBy(body.tools, (tool) => tool.name),
    outputSchema: body.outputSchema ?? null
  });
}

/** One node: its declaration (with any child graph), and the carried agent or tool it names. */
export function nodeFingerprint(node: AgentWorkflowNode, agents: ReadonlyMap<string, AgentSpec>, tools: ReadonlyMap<string, StudioToolDeclaration>): string {
  const agentId = typeof node.config?.agentId === "string" ? node.config.agentId : undefined;
  const toolName = typeof node.config?.tool === "string" ? node.config.tool : undefined;
  return studioFingerprint({
    node,
    agent: agentId === undefined ? null : agents.get(agentId) ?? null,
    tool: toolName === undefined ? null : tools.get(toolName) ?? null
  });
}

export function workflowFingerprint(workflow: AgentWorkflow): string {
  return studioFingerprint(workflow);
}

function sortedBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
