// Where the steps of a fork or replay came from, and how the page names the run they came from: one concern, pure.
// A fork or replay is seeded with its parent's step records up to the checkpoint it started from and runs on from the
// step after it (core's resume starts at the checkpoint's superstep + 1, and the lineage's `parentStep` is that
// superstep + 1). So a record before `parentStep` is not this run's work: it was taken as it was, or, for a node edited
// at the checkpoint's step, taken and edited. Its model and tool calls and its trace spans are on the parent run, and
// every surface that shows such a record (Calls, the node's foot, the trace) says so in the words built here.

import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";

type StepRecord = Pick<StudioRunView["steps"][number], "nodeId" | "superstep">;

/** `own`: this run executed the record. `inherited`: taken as it was from the parent. `edited`: taken and edited. */
export type RecordOrigin = "own" | "inherited" | "edited";

export function recordOrigin(lineage: StudioRunLineage | undefined, record: StepRecord): RecordOrigin {
  if (lineage === undefined || lineage.relation === "copy" || lineage.parentStep === null) return "own";
  if (record.superstep + 1 > lineage.parentStep) return "own";
  return record.superstep + 1 === lineage.parentStep && lineage.editedNodeIds.includes(record.nodeId) ? "edited" : "inherited";
}

/** A node's records in a run: the steps (as the strip numbers them) taken from the parent, and how many this run executed. */
export interface NodeOrigins {
  readonly taken: ReadonlyArray<{ readonly step: number; readonly edited: boolean }>;
  readonly own: number;
}

export function nodeOrigins(view: Pick<StudioRunView, "steps" | "lineage"> | undefined, nodeId: string): NodeOrigins {
  const taken: Array<{ step: number; edited: boolean }> = [];
  let own = 0;
  for (const record of view?.steps ?? []) {
    if (record.nodeId !== nodeId) continue;
    const origin = recordOrigin(view?.lineage, record);
    if (origin === "own") own += 1;
    else if (!taken.some((item) => item.step === record.superstep + 1)) taken.push({ step: record.superstep + 1, edited: origin === "edited" });
  }
  return { taken, own };
}

/** The run a fork, replay or copy came from, as the page can name it. */
export type ParentRun =
  /** On this thread: "run 1" (its place in the thread). */
  | { readonly kind: "numbered"; readonly runId: string; readonly number: number }
  /** A stateless run (no thread), or a thread whose runs are not listed yet: openable by id, without a number. */
  | { readonly kind: "unnumbered"; readonly runId: string; readonly stateless: boolean }
  /** The thread is listed and the run is not on it any more. */
  | { readonly kind: "gone"; readonly runId: string };

type ThreadRuns = Readonly<Record<string, { readonly runs: ReadonlyArray<{ readonly id: string }> } | undefined>>;

export function parentRunOf(view: Pick<StudioRunView, "threadId" | "lineage"> | undefined, threads: ThreadRuns): ParentRun | undefined {
  const lineage = view?.lineage;
  if (view === undefined || lineage === undefined) return undefined;
  const runId = lineage.parentRunId;
  if (view.threadId === null) return { kind: "unnumbered", runId, stateless: true };
  const thread = threads[view.threadId];
  if (thread === undefined) return { kind: "unnumbered", runId, stateless: false };
  const at = thread.runs.findIndex((item) => item.id === runId);
  return at < 0 ? { kind: "gone", runId } : { kind: "numbered", runId, number: at + 1 };
}

/** "run 1", "a stateless run", "the run it came from" or "a run no longer on this thread". */
export function parentWords(parent: ParentRun): string {
  if (parent.kind === "numbered") return `run ${parent.number}`;
  if (parent.kind === "gone") return "a run no longer on this thread";
  return parent.stateless ? "a stateless run" : "the run it came from";
}

const list = (steps: readonly number[]) => steps.length === 1 ? String(steps[0])
  : `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}`;

/** The Calls tab's lineage sentence, split around the parent's name (a link): "Step 2 came from [run 1] as it was. …". */
export function callsLineageWords(origins: NodeOrigins, parent: ParentRun): { readonly before: string; readonly after: string } | undefined {
  if (origins.taken.length === 0) return undefined;
  const steps = origins.taken.map((item) => item.step);
  const one = steps.length === 1;
  const edited = origins.taken.find((item) => item.edited);
  const how = edited === undefined ? (one ? " as it was" : " as they were")
    : one ? ", its output edited in this fork" : `, step ${edited.step}'s output edited in this fork`;
  const where = parent.kind === "gone" ? "were" : "are";
  return { before: `${one ? "Step" : "Steps"} ${list(steps)} came from `, after: `${how}. ${one ? "Its" : "Their"} calls ${where} on that run.` };
}

/** The trace's lineage line: the steps the run took from its parent have their spans on the parent's trace. */
export function traceLineageWords(lineage: StudioRunLineage | undefined, parent: ParentRun | undefined): string | undefined {
  if (lineage === undefined || parent === undefined || lineage.relation === "copy" || lineage.parentStep === null || lineage.parentStep < 1) return undefined;
  const steps = lineage.parentStep === 1 ? "Step 1" : `Steps 1–${lineage.parentStep}`;
  const edited = lineage.editedNodeIds.length === 0 ? "" : `, ${lineage.editedNodeIds.join(", ")} edited in this fork`;
  const where = parent.kind === "gone" ? "were" : "are";
  return `${steps} came from ${parentWords(parent)}${edited}, so ${lineage.parentStep === 1 ? "its" : "their"} spans ${where} on that run's trace.`;
}

/** A word for the node's foot when the shown record was taken from the parent; "" for this run's own. */
export function footOrigin(origin: RecordOrigin, parent: ParentRun | undefined): string {
  if (origin === "own" || parent === undefined) return "";
  return origin === "edited" ? `taken from ${parentWords(parent)}, edited in this fork` : `taken from ${parentWords(parent)}`;
}
