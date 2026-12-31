// A step that ran more than once in the turn shown (STUDIO-10X §6.5 "Aggregated | Expanded", a loop's passes, a retried
// step): one concern, pure. Aggregated, its card says ×N beside its time, which is then the sum of its runs' own times
// (calm rule 16: a total is the sum of its parts, from the server's run totals; without a row for every run there is
// no total). Expanded, its card lists each run in order, each with its pass ("Pass 2 of 3" when the turn went
// round three times, from the step's own `loopPasses`; "Run 2" outside a loop), its one-line output and its own time. While a step inside a loop runs, its
// card says which pass it is in, read from the newest checkpoint's loop counters (core's `state.loops`).

import type { StudioCheckpoint, StudioGraphDocument } from "@omega/studio-protocol/client";
import { studioLoopPassesOf } from "@omega/studio-protocol/client";
import type { NodeLoop } from "./back-edges.js";
import { errorLine, previewLine, type PreviewText, type StepRecord } from "./node-preview.js";
import { nodeTime, seconds, type NodeTotalsSource } from "./node-times.js";

/** How many runs an Expanded card lists before it says how many more there are. */
export const RUNS_SHOWN = 8;
/** One listed run's row on an Expanded card, and the space under the list. */
export const RUN_ROW_HEIGHT = 20;
const LIST_PAD = 8;

export interface NodeRun {
  /** 1 for the step's first run in the turn. */
  readonly at: number;
  /** "Pass 2 of 3" of the passes that ran ("Pass 2" while more may come), or "Run 2" outside a loop. */
  readonly label: string;
  readonly line: PreviewText | undefined;
  readonly time: string | undefined;
  readonly failed: boolean;
}

export interface NodeRuns {
  readonly count: number;
  /** The sum of the runs' own times, when the totals have every one. */
  readonly total: string | undefined;
  readonly wait: string | undefined;
  readonly runs: readonly NodeRun[];
}

type Graph = Pick<StudioGraphDocument, "nodes" | "edges">;

/**
 * Each node's runs by the moment shown (records in the order they ran), for every node that ran more than once. `ran`: how
 * many times each node ran in the whole turn, once the turn is over.
 */
export function nodeRunsByNode(
  records: readonly StepRecord[], graph: Graph, taken: ReadonlySet<string>, totals: NodeTotalsSource | undefined, ran?: ReadonlyMap<string, number>
): ReadonlyMap<string, NodeRuns> {
  const byNode = new Map<string, StepRecord[]>();
  for (const record of records) {
    if (record.status === "skipped") continue;
    byNode.set(record.nodeId, [...(byNode.get(record.nodeId) ?? []), record]);
  }
  const out = new Map<string, NodeRuns>();
  for (const [nodeId, list] of byNode) if (list.length > 1) out.set(nodeId, nodeRuns(nodeId, list, graph, taken, totals, ran?.get(nodeId)));
  return out;
}

function nodeRuns(nodeId: string, list: readonly StepRecord[], graph: Graph, taken: ReadonlySet<string>, totals: NodeTotalsSource | undefined, ran: number | undefined): NodeRuns {
  const passes = list.map((record) => studioLoopPassesOf(record)?.at(-1)?.pass);
  // The passes of a loop inside another loop begin anew with each round of the outer one: the step's runs do not count them.
  const of = ran !== undefined && passes.every((pass, index) => pass === index + 1) ? ` of ${ran}` : "";
  const runs = list.map((record, index): NodeRun => {
    const time = nodeTime(totals, nodeId, index + 1);
    const pass = passes[index];
    return {
      at: index + 1,
      label: pass === undefined ? `Run ${index + 1}` : `Pass ${pass}${of}`,
      line: record.status === "failed" ? errorLine(record) : previewLine(record, graph, taken),
      time: time?.own,
      failed: record.status === "failed"
    };
  });
  const rows = list.map((_, index) => totals?.steps.find((step) => step.nodeId === nodeId && step.occurrence === index + 1));
  const complete = rows.every((row) => row !== undefined && row.agentMs !== null);
  const waited = rows.reduce((sum, row) => sum + (row?.humanWaitMs ?? 0), 0);
  return {
    count: list.length,
    total: complete ? seconds(rows.reduce((sum, row) => sum + (row?.agentMs ?? 0), 0)) || undefined : undefined,
    wait: waited > 0 ? `✋ ${seconds(waited)}` : undefined,
    runs
  };
}

/** How many times each node ran in the whole turn (the newest point), for the slots of an Expanded map. */
export function runCounts(records: readonly StepRecord[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const record of records) if (record.status !== "skipped") counts.set(record.nodeId, (counts.get(record.nodeId) ?? 0) + 1);
  return new Map([...counts].filter(([, count]) => count > 1));
}

/** The slot an Expanded card needs to list `count` runs (at most RUNS_SHOWN, then one "more" row). */
export function expandedHeight(base: number, count: number): number {
  const rows = Math.min(count, RUNS_SHOWN) + (count > RUNS_SHOWN ? 1 : 0);
  return base + rows * RUN_ROW_HEIGHT + LIST_PAD;
}

/**
 * "pass 2 · max 3" for a step that runs now inside a loop, in the words of the loop's own edge: the pass its innermost loop
 * is in at `checkpoint` (core keeps each loop's `pass` and `maxPasses` in `state.loops`) and the most it may take; undefined outside a loop or when the checkpoint says nothing.
 */
export function runningPass(loop: NodeLoop | undefined, checkpoint: StudioCheckpoint | undefined): string | undefined {
  if (loop === undefined || checkpoint === undefined) return undefined;
  const loops = checkpoint.state.loops;
  if (typeof loops !== "object" || loops === null || Array.isArray(loops)) return undefined;
  const state = (loops as Record<string, unknown>)[loop.edgeId];
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  const { pass, maxPasses } = state as { pass?: unknown; maxPasses?: unknown };
  if (typeof pass !== "number" || !Number.isInteger(pass) || pass < 1) return undefined;
  const ceiling = typeof maxPasses === "number" && Number.isInteger(maxPasses) ? maxPasses : loop.maxPasses;
  return ceiling === undefined ? `pass ${pass}` : `pass ${pass} · max ${ceiling}`;
}
