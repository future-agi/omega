// A step as people read it: one concern, pure. The headline says what finished and what comes next ("After
// step 2 · finished: route · next: fast"), and the lifecycle view is the state with every value left out:
// which node ran, how it ended, how many attempts it took and how long. Choosing it changes only what is
// shown, never what was read from the server.

import { isStudioCancelledStep, isStudioInterruptedStep, type StudioCheckpoint } from "@omega/studio-protocol/client";
import type { NodeStatus } from "../run/status.js";
import type { Json } from "./json-patch.js";
import { seconds } from "../graph/node-times.js";

export interface LifecycleRow {
  readonly nodeId: string;
  readonly status: NodeStatus;
  readonly attempts: number | undefined;
  readonly durationMs: number | undefined;
  readonly error: string | undefined;
}

export interface StepLifecycle {
  readonly completed: readonly string[];
  readonly next: readonly string[];
  readonly steps: readonly LifecycleRow[];
}

/** "After step 2 · finished: route · next: fast" for the step at `index` of the strip. */
export function stepHeadline(steps: readonly StudioCheckpoint[], index: number): string {
  const step = steps[index];
  if (step === undefined) return "";
  const before = new Set(index === 0 ? [] : steps[index - 1]!.completedNodeIds);
  const finished = step.completedNodeIds.filter((id) => !before.has(id));
  const parts = [`After step ${index + 1}`];
  if (step.phase === "failed") parts.push(`stopped: ${step.scheduledNodeIds.join(", ") || "a step"}`);
  else if (finished.length > 0) parts.push(`finished: ${finished.join(", ")}`);
  if (step.phase === "waiting") parts.push(`waiting at: ${step.nextNodeIds.join(", ")}`);
  else if (step.nextNodeIds.length > 0) parts.push(`next: ${step.nextNodeIds.join(", ")}`);
  return parts.join(" · ");
}

const STEP_STATUS: Readonly<Record<string, NodeStatus>> = { succeeded: "done", failed: "failed", waiting: "waiting", skipped: "not-run" };

/** The lifecycle of a step's state: its step records without their inputs and outputs. */
export function stepLifecycle(checkpoint: StudioCheckpoint): StepLifecycle {
  const records = (checkpoint.state as { readonly steps?: unknown }).steps;
  const steps = Array.isArray(records) ? records.flatMap((record) => lifecycleRow(record as Json)) : [];
  return { completed: checkpoint.completedNodeIds, next: checkpoint.nextNodeIds, steps };
}

function lifecycleRow(record: Json): LifecycleRow[] {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return [];
  const row = record as { readonly [key: string]: Json };
  if (typeof row.nodeId !== "string") return [];
  const started = typeof row.startedAt === "string" ? Date.parse(row.startedAt) : Number.NaN;
  const ended = typeof row.endedAt === "string" ? Date.parse(row.endedAt) : Number.NaN;
  const durationMs = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : undefined;
  return [{
    nodeId: row.nodeId,
    status: isStudioCancelledStep(row) ? "cancelled" : isStudioInterruptedStep(row) ? "interrupted" : STEP_STATUS[String(row.status)] ?? "not-run",
    attempts: typeof row.attempts === "number" ? row.attempts : undefined,
    durationMs,
    error: typeof row.error === "string" ? row.error : undefined
  }];
}

export function formatDuration(ms: number | undefined): string {
  // The map's and the story's format, so a run's time in Runs reads as its steps' do.
  return ms === undefined ? "" : seconds(ms);
}
