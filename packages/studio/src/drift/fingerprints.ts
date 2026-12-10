// The graph a run ran on, as fingerprints: one concern. The entry's whole declaration (entryFingerprint)
// and each top-level node's (nodeFingerprint: the node with any child graph, and the carried agent or tool
// declaration it names), so a changed agent instruction or tool schema shows as that node changing.

import type { AgentWorkflow } from "@omega/core";
import { entryFingerprint, nodeFingerprint, studioFingerprint } from "../graph/fingerprint.js";
import type { StudioEntryBody } from "../project/types.js";

export interface StudioGraphFingerprints {
  readonly entry: string;
  /** Top-level node id to fingerprint. */
  readonly nodes: Readonly<Record<string, string>>;
}

/** What an entry declares now (a workflow or team graph; an agent entry has no nodes to compare). */
export function entryGraphFingerprints(kind: string, body: StudioEntryBody): StudioGraphFingerprints {
  const agents = new Map(body.agents.map((agent) => [agent.id, agent]));
  const tools = new Map(body.tools.map((tool) => [tool.name, tool]));
  const nodes = body.workflow?.nodes ?? [];
  return { entry: entryFingerprint(kind, body), nodes: Object.fromEntries(nodes.map((node) => [node.id, nodeFingerprint(node, agents, tools)])) };
}

/**
 * The same comparison from a graph alone (the graph stored with every run), for runs that started before
 * fingerprints were recorded. Both sides of a comparison must come from the same function.
 */
export function graphOnlyFingerprints(workflow: AgentWorkflow): StudioGraphFingerprints {
  return {
    entry: studioFingerprint(workflow),
    nodes: Object.fromEntries(workflow.nodes.map((node) => [node.id, studioFingerprint({ node })]))
  };
}
