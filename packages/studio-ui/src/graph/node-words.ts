// What a node card says about the node itself (STUDIO-10X §6.5, "Node card"): one concern, pure. Its name is its
// label, else its id in words (the story names a step the same way, so the map and the conversation never disagree);
// its kind is one word; and before it has run in the turn shown, line 2 says what the node is, from the graph document
// only: an agent's model and its tools by name, a tool step's tool, a decision's condition path, a nested graph's size. A
// fact the document does not hold is left out, never guessed.

import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import { humanize } from "../story/agent-name.js";
import { plural } from "../util/shared-guards.js";
import { onlyLooks } from "../run/reader-words.js";

/** "lookup_order" → "Lookup order", "sync-crm" → "Sync crm": the story's rule, the same function (story/agent-name.ts). */
export { humanize };

/** A node's name in words: its label, else its own id humanized. */
export function nodeName(node: Pick<StudioGraphNode, "label" | "localId">): string {
  return node.label !== null && node.label.trim() !== "" ? node.label : humanize(node.localId);
}

const KIND_WORD: Readonly<Record<string, string>> = {
  input: "Input", agent: "Agent", tool: "Tool", decision: "Decision", wait: "Wait", approval: "Approval", output: "Output",
  workflow: "Workflow", map: "Map",
  // A generic step of another framework's graph (a LangGraph node: any function).
  node: "Step"
};

/** The kind as one word, shown at 12 px on line 1. */
export function kindWord(kind: string): string {
  return KIND_WORD[kind] ?? humanize(kind);
}

/** "vertex:gemini-3.5-flash" → "gemini-3.5-flash": the provider prefix is the key's business, not the card's. */
export function modelWord(model: string): string {
  const at = model.lastIndexOf(":");
  return at >= 0 && at < model.length - 1 ? model.slice(at + 1) : model;
}

const stringList = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : undefined;

/** The condition paths a decision routes on: those of its outgoing edges, as declared (`output.content` → "content"). */
function routedOn(graph: Pick<StudioGraphDocument, "edges">, nodeId: string): readonly string[] {
  const paths = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.source !== nodeId || edge.condition === null) continue;
    paths.add((edge.condition.path ?? "output").replace(/^output\.?/, "") || "output");
  }
  return [...paths];
}

/**
 * Line 2 before the node has run: what it is. Agent "gemini-3.5-flash · write_file, issue_refund" (its model and each
 * tool by name, read from the graph's config, each only when present; a long list is cut on the card, its whole text
 * one hover away in the title); Tool "tool lookup_order"; Decision "route on route"; a nested graph "3 steps inside";
 * otherwise the step's own description when it has one. Undefined when the document says nothing more than the kind.
 */
export function aboutLine(node: StudioGraphNode, graph: Pick<StudioGraphDocument, "edges">): string | undefined {
  const config = node.config ?? {};
  if (node.kind === "agent") {
    const parts: string[] = [];
    if (typeof config.model === "string" && config.model !== "") parts.push(modelWord(config.model));
    const tools = stringList(config.tools);
    if (tools !== undefined) parts.push(tools.length === 0 ? "no tools" : tools.join(", "));
    if (parts.length > 0) return parts.join(" · ");
  }
  if (node.kind === "tool" && typeof config.tool === "string") return `tool ${config.tool}`;
  if (node.kind === "decision") {
    const paths = routedOn(graph, node.id);
    if (paths.length > 0) return `route on ${paths.join(", ")}`;
  }
  if (node.subgraph !== null && !node.subgraph.expanded) return `${plural(node.subgraph.totalNodeCount, "step")} inside`;
  if (node.kind === "input") return onlyLooks() ? "The input" : "Your input";
  if (node.kind === "output") return "The answer";
  return node.description !== null && node.description.trim() !== "" ? node.description : undefined;
}
