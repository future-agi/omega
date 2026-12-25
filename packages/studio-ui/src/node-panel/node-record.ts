// What one node did in the run shown: one concern, pure. Its newest step record up to the selected step (and, for a
// node that ran more than once, the step at which each of its runs is that record, and how that run went), the
// attempts its node declares (core's `retry.maxAttempts`, `maxAttempts` or `retries`, clamped 1..10 as the
// runner clamps them), and, when that record failed, the state around the failure: the run's `failed`
// checkpoint at that step, else the last checkpoint before it.

import type { StudioCheckpoint, StudioGraphNode, StudioRunView } from "@omega/studio-protocol/client";
import { graphPass, hasGraphSteps } from "../run/graph-steps.js";
import type { RunModel } from "../run/run-model.js";
import type { NodeStatus } from "../run/status.js";
import { recordedStatus } from "../story/step-rows.js";
import { seconds } from "../graph/node-times.js";

export type NodeStepRecord = StudioRunView["steps"][number];

/** The node's newest step record, at or before `checkpoint`'s step when one is selected. */
export function nodeRecord(view: StudioRunView | undefined, nodeId: string, checkpoint: StudioCheckpoint | undefined): NodeStepRecord | undefined {
  if (view === undefined) return undefined;
  const records = view.steps.filter((step) => step.nodeId === nodeId);
  const limit = checkpoint?.superstep;
  const shown = limit === undefined ? records : records.filter((step) => step.superstep <= limit);
  return shown.at(-1);
}

/**
 * The strip's step (0-based, as `stepCheckpoints` lists them) at which `nodeRecord` gives the node's `occurrence`-th
 * record (1 for its first; a step row's occurrence): the first checkpoint from that record's superstep and before the
 * node's next record. Undefined for its newest record (the newest point gives it, with no step selected), and when no
 * checkpoint falls between the two (a run that saved none there).
 */
export function occurrenceStep(view: StudioRunView | undefined, checkpoints: readonly StudioCheckpoint[], nodeId: string, occurrence: number): number | undefined {
  const records = view?.steps.filter((step) => step.nodeId === nodeId) ?? [];
  const record = records[occurrence - 1];
  const next = records[occurrence];
  if (record === undefined || next === undefined || hasGraphSteps(view)) return undefined;
  const index = checkpoints.findIndex((checkpoint) => checkpoint.superstep >= record.superstep && checkpoint.superstep < next.superstep);
  return index < 0 ? undefined : index;
}

/**
 * The strip's step (0-based) at which `nodeRecord` gives the node's run that started at `startedAt` (a Timing row's,
 * as its trace recorded it). Timing counts only the runs its turn ran, while a fork's or replay's record starts with the
 * records it took from the run it came from, so the run is found by its own record, never by Timing's count. Core stamps
 * a record's start before the step's started event, so it is the node's newest record that started at or before the
 * trace's start, within 50 ms, never a later one however close. Undefined for the node's newest record, as
 * `occurrenceStep`, when no record started then (its start unknown, or not saved yet), and when two records share that
 * start (ambiguous): the newest record opens then, as at RC1.
 */
export function startedStep(view: StudioRunView | undefined, checkpoints: readonly StudioCheckpoint[], nodeId: string, startedAt: string | null): number | undefined {
  const start = startedAt === null ? Number.NaN : Date.parse(startedAt);
  if (view === undefined || !Number.isFinite(start)) return undefined;
  let occurrence: number | undefined;
  let latest = Number.NEGATIVE_INFINITY;
  let ambiguous = false;
  for (const [index, record] of view.steps.filter((step) => step.nodeId === nodeId).entries()) {
    const began = Date.parse(record.startedAt);
    if (!Number.isFinite(began) || began > start || start - began > 50) continue;
    if (began > latest) { occurrence = index + 1; latest = began; ambiguous = false; }
    else if (began === latest) ambiguous = true;
  }
  return occurrence === undefined || ambiguous ? undefined : occurrenceStep(view, checkpoints, nodeId, occurrence);
}

/** `startedStep` for a graph without a step strip (run/graph-steps.ts): which run of its node began at `startedAt`. */
export function startedPass(view: StudioRunView | undefined, nodeId: string, startedAt: string | null): number | undefined {
  const at = view?.steps.filter((step) => step.nodeId === nodeId).findIndex((step) => step.startedAt === startedAt) ?? -1;
  return at < 0 ? undefined : graphPass(view, nodeId, at + 1);
}

/** Which of the node's records (1 for its first) `nodeRecord` gives at `checkpoint`; undefined when it gives none. */
export function recordOccurrence(view: StudioRunView | undefined, nodeId: string, checkpoint: StudioCheckpoint): number | undefined {
  const record = nodeRecord(view, nodeId, checkpoint);
  return view === undefined || record === undefined ? undefined : view.steps.filter((step) => step.nodeId === nodeId).indexOf(record) + 1;
}

/**
 * How the run of the node shown went: the page's status for the node while the record shown is its newest (or it has
 * none yet), which follows the run as it goes; an earlier run's by its own record, as the story's row for that run says,
 * so a later run that failed or was cancelled never marks it. An earlier record that waited was resumed by a later run
 * of the node, so it reads as waiting then; a skipped one has no status.
 */
export function shownStatus(run: Pick<RunModel, "view" | "nodes">, nodeId: string, record: NodeStepRecord | undefined): NodeStatus | undefined {
  const newest = run.view?.steps.filter((step) => step.nodeId === nodeId).at(-1);
  if (record === undefined || record === newest) return run.nodes[nodeId];
  return record.status === "skipped" ? undefined : recordedStatus(record.status, record.error);
}

/** The attempts the node may take, from its declared config; 1 when it declares none. */
export function declaredAttempts(node: StudioGraphNode | undefined): number {
  const config = node?.config ?? {};
  const retry = config.retry;
  const nested = typeof retry === "object" && retry !== null && !Array.isArray(retry) ? (retry as Record<string, unknown>).maxAttempts : undefined;
  const raw = [nested, config.maxAttempts, config.retries].find((value) => typeof value === "number" && Number.isFinite(value));
  return raw === undefined ? 1 : Math.min(10, Math.max(1, Math.floor(raw as number)));
}

/** "Attempt 2 of 2" (or "Attempt 2" when the node declares fewer than it took). */
export function attemptLine(record: NodeStepRecord, node: StudioGraphNode | undefined): string {
  const attempts = record.attempts ?? 1;
  const declared = declaredAttempts(node);
  return declared >= attempts && declared > 1 ? `Attempt ${attempts} of ${declared}` : `Attempt ${attempts}`;
}

/** The state when the step failed: its `failed` checkpoint, else the newest checkpoint before that step. */
export function failureState(checkpoints: readonly StudioCheckpoint[], record: NodeStepRecord): StudioCheckpoint | undefined {
  const failed = checkpoints.find((checkpoint) => checkpoint.phase === "failed" && checkpoint.superstep === record.superstep);
  if (failed !== undefined) return failed;
  return checkpoints.filter((checkpoint) => checkpoint.superstep < record.superstep).at(-1);
}

export function stepDuration(record: Pick<NodeStepRecord, "startedAt" | "endedAt">): string {
  const ms = Date.parse(record.endedAt) - Date.parse(record.startedAt);
  // The map's format, so the step page and the step's card say the same time.
  return Number.isFinite(ms) ? seconds(ms) : "";
}
