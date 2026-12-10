// A descendant's checkpoints read from the child checkpoint store: one concern. A parent checkpoint keeps only its direct
// child's history, so a grandchild's finished-step checkpoints (and below) are read from the store by the child's run
// id, found level by level through the checkpoint that recorded each child.

import { isJsonObject, parseStudioCheckpoint, type StudioCheckpoint } from "@omega/studio-protocol";
import type { WorkflowChildCheckpointStore } from "@omega/core";
import { ownField } from "../own-fields.js";

/** One level of the path to a stored descendant: the node, the map item, and the checkpoint that recorded the child. */
export interface StoredLevel {
  readonly nodeId: string;
  readonly itemIndex?: number;
  readonly parentCheckpointId: string;
}

/** A descendant at the end of a namespace: its run, its stored checkpoints (oldest first) and the path from the top. */
export interface StoredChild {
  readonly node: string;
  readonly namespace: string;
  readonly index: number | undefined;
  readonly runId: string;
  readonly history: readonly StudioCheckpoint[];
  readonly levels: readonly StoredLevel[];
}

/** The child runs a checkpoint's step records hold for a node: each run id, with its map index. */
function childRunsAt(checkpoint: StudioCheckpoint, nodeId: string): Array<{ readonly runId: string; readonly index: number | undefined }> {
  const steps = ownField(checkpoint.state, "steps");
  if (!Array.isArray(steps)) return [];
  const found: Array<{ runId: string; index: number | undefined }> = [];
  for (const step of steps) {
    if (!isJsonObject(step) || ownField(step, "nodeId") !== nodeId) continue;
    const runs = ownField(step, "childRuns");
    if (!Array.isArray(runs)) continue;
    for (const run of runs) {
      if (!isJsonObject(run)) continue;
      const runId = ownField(run, "runId"), index = ownField(run, "index");
      if (typeof runId === "string") found.push({ runId, index: typeof index === "number" ? index : undefined });
    }
  }
  return found;
}

function parsed(values: readonly unknown[]): StudioCheckpoint[] {
  const out: StudioCheckpoint[] = [];
  for (const value of values) {
    try { out.push(parseStudioCheckpoint(value)); } catch { /* a stored entry that is not a checkpoint is skipped */ }
  }
  return out;
}

/**
 * The descendants at the end of `namespace` (`a:b:c`) under a run's checkpoints, read from the store: at each level, every
 * child run any checkpoint of the level above recorded for that node (newest checkpoint first, each run once). Empty when the
 * store holds nothing for the path, so a run recorded before the store existed reads as having no descendant history.
 */
export async function storedChildrenIn(
  store: WorkflowChildCheckpointStore, topCheckpoints: readonly StudioCheckpoint[], namespace: string
): Promise<StoredChild[]> {
  const parts = namespace.split(":");
  let level: Array<{ checkpoints: readonly StudioCheckpoint[]; levels: readonly StoredLevel[]; prefix: string }> = [{ checkpoints: topCheckpoints, levels: [], prefix: "" }];
  const result: StoredChild[] = [];
  for (const [depth, node] of parts.entries()) {
    const next: typeof level = [];
    const seen = new Set<string>();
    for (const holder of level) {
      for (const checkpoint of [...holder.checkpoints].reverse()) {
        for (const run of childRunsAt(checkpoint, node)) {
          if (seen.has(run.runId)) continue;
          seen.add(run.runId);
          const history = parsed(await store.childCheckpoints(run.runId));
          if (history.length === 0) continue;
          const namespaceHere = holder.prefix === "" ? node : `${holder.prefix}:${node}`;
          const levels = [...holder.levels, { nodeId: node, ...(run.index === undefined ? {} : { itemIndex: run.index }), parentCheckpointId: checkpoint.id }];
          if (depth === parts.length - 1) result.push({ node, namespace: namespaceHere, index: run.index, runId: run.runId, history, levels });
          else next.push({ checkpoints: history, levels, prefix: namespaceHere });
        }
      }
    }
    level = next;
  }
  return result;
}
