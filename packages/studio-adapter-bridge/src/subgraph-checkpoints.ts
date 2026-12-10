// A root checkpoint's declared-subgraph checkpoints, composed from the bridge's two history reads: `childrenOf` names the
// declared child namespaces the root checkpoint's tasks ran, and each namespace's anchored history says which of its
// checkpoints came from THAT root checkpoint (root_checkpoint_id). Ids, namespaces, next and time only: never values.

import type { BridgeClient } from "./client.js";

export interface BridgeSubgraphCheckpoint {
  readonly checkpoint_id: string;
  readonly checkpoint_ns: string;
  /** The root graph's subgraph node. */
  readonly name: string;
  readonly next: readonly string[];
  readonly created_at: string;
}
export type BridgeSubgraphCheckpointsResult = { readonly status: "ok"; readonly items: readonly BridgeSubgraphCheckpoint[] }
  | { readonly status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };

/** Newest first across every child namespace; the caller caps the list. `rootCheckpointId` is the NATIVE root checkpoint id. */
export async function readSubgraphCheckpoints(client: BridgeClient, entryId: string, threadId: string, rootCheckpointId: string,
  timeoutMs: number = 30_000): Promise<BridgeSubgraphCheckpointsResult> {
  const children = await client.historyChildren(entryId, threadId, rootCheckpointId, timeoutMs);
  if (children.status !== "ok") return children;
  const items: BridgeSubgraphCheckpoint[] = [];
  for (const child of children.children) {
    const history = await client.history(entryId, threadId, 100, timeoutMs, child.checkpoint_ns, true);
    if (history.status !== "ok") return history;
    for (const checkpoint of history.checkpoints) {
      if (checkpoint.root_checkpoint_id !== rootCheckpointId || checkpoint.created_at === undefined) continue;
      items.push({ checkpoint_id: checkpoint.checkpoint_id, checkpoint_ns: checkpoint.checkpoint_ns, name: child.name,
        next: [...checkpoint.next], created_at: checkpoint.created_at });
    }
  }
  const at = (item: BridgeSubgraphCheckpoint) => Date.parse(item.created_at);
  items.sort((a, b) => at(b) - at(a) || (a.checkpoint_id < b.checkpoint_id ? 1 : a.checkpoint_id > b.checkpoint_id ? -1 : 0));
  return { status: "ok", items };
}
