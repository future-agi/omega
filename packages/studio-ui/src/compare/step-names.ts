// What both comparisons call a step: the map's own name for its node (graph/node-words.ts nodeName, the node card's),
// and for a node the map does not draw, the story's (story/step-rows.ts nodeTitle). The graph is the one the page read
// for the run's entry (story/agent-name.ts keptEntryGraph, what the turns name steps by); before it is read, the node id.

import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { keptEntryGraph } from "../story/agent-name.js";
import { nodeTitle } from "../story/step-rows.js";

/** "check" → "Check the order", as the map names it; the id itself while no graph is known. */
export function stepName(graph: StudioGraphDocument | undefined, nodeId: string): string {
  if (graph === undefined) return nodeId;
  const node = graph.nodes.find((item) => item.id === nodeId);
  return node === undefined ? nodeTitle(graph, nodeId) : nodeName(node);
}

/** The graph the page last read for a run's entry (`fallback` when the run names none); undefined before any read. */
export function graphFor(connection: object, epoch: number, entryId: string | null | undefined, fallback?: string): StudioGraphDocument | undefined {
  const entry = entryId ?? fallback;
  return entry === undefined || entry === "" ? undefined : keptEntryGraph(connection, epoch, entry, undefined);
}
