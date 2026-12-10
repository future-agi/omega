// The finished tree as the tree step's output: one concern, pure. Every node of TreeResult.nodes, in its order,
// with its parent, status, attempts and last evidence, and the verdict of the last certificate the watch saw it
// get (null when it was never checked, or when the tree did not run through the watch).

import type { TreeResult } from "@omega/core";
import { isJsonValue, STUDIO_TREE_PROTOCOL, type StudioTreeResult, type StudioTreeResultNode } from "@omega/studio-protocol";
import type { StudioWatchedTree } from "./watch.js";

export function studioTreeResult(result: TreeResult, watched: StudioWatchedTree | undefined): StudioTreeResult {
  const nodes = result.nodes.map((node): StudioTreeResultNode => ({
    id: node.id,
    parentId: node.parentId ?? null,
    depth: node.depth,
    goal: node.goal,
    status: node.status,
    attempts: node.attempts,
    assignee: node.assignee ?? null,
    childIds: [...node.childIds],
    verdict: watched?.certificates.get(node.id)?.verdict ?? null,
    evidence: node.evidence ?? null,
    certificateKind: node.certificateKind ?? null,
    recalled: node.recalled === true,
    ...(node.output !== undefined && isJsonValue(node.output) ? { output: node.output } : {})
  }));
  return {
    protocol: STUDIO_TREE_PROTOCOL,
    tree: watched?.tree ?? result.runId ?? "unwatched",
    verified: result.verified,
    reason: result.reason ?? null,
    rootId: result.root.id,
    nodes
  };
}
