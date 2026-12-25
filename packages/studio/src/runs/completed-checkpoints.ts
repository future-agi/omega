// The checkpoints core's record of a run leaves to the run index: one concern. An earlier release sees a long run with its first
// and its newest checkpoint only (runs/checkpoint-rows.ts), goes on with it, and saves its record with those and the ones it
// added. The index still holds the ones between them, and a reader of the record takes them from there.

import type { AgentWorkflowCheckpoint, WorkflowRunRecord } from "@omega/core";

/** The record with the checkpoints it left to the run index (`indexed`, the index's list of the run); any other record as it is. */
export function withIndexedCheckpoints(
  record: WorkflowRunRecord,
  indexed: readonly AgentWorkflowCheckpoint[] | undefined,
): WorkflowRunRecord {
  const checkpoints =
    indexed === undefined ? undefined : completedCheckpoints(record.run.checkpoints, indexed);
  return checkpoints === undefined ? record : { ...record, run: { ...record.run, checkpoints } };
}

/**
 * `kept` with those of `indexed` that lie between its first and its second, when `indexed` begins with the first and then goes
 * on as `kept` does from its second on; undefined when it does not, or when there is nothing between them. A run pruned to
 * its newest checkpoint begins with another one, so what a prune removed never comes back from here.
 */
export function completedCheckpoints(
  kept: readonly AgentWorkflowCheckpoint[],
  indexed: readonly AgentWorkflowCheckpoint[],
): AgentWorkflowCheckpoint[] | undefined {
  if (kept.length < 2 || indexed.length <= kept.length || kept[0]!.id !== indexed[0]!.id)
    return undefined;
  const second = indexed.length - kept.length + 1;
  if (kept.some((checkpoint, at) => at > 0 && checkpoint.id !== indexed[second + at - 1]!.id))
    return undefined;
  return [...indexed.slice(0, second), ...kept.slice(1)];
}
