// A run's totals: one concern, pure. The run line's numbers folded from what Studio recorded for the run (its event
// log, in seq order) and its waits for a person (its interrupt rows), never estimated (protocol run-totals.ts says what
// each number means). Times are measured on intervals so nothing is counted twice: attempts are the spans of each root
// workflow run id's events (a nested workflow's events fall inside its parent's), a person's time is the union of
// every wait from when the run began waiting to when it was decided, and agent time is attempt time outside it. The step
// rows are the steps this turn's own runs started; each call belongs to the step that made it (a child workflow's to the
// step that ran the child), placed by the one path the trace tree uses too (call-steps.ts), and a row is never made up
// for a call. Cost is summed in whole picodollars (bigint), so the rows add up to the run; a call no step of this turn made (none
// should be) counts in the run only.

import type { JsonObject } from "@omega/core";
import {
  isStudioInterruptedStep, STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_PICO_PER_USD, studioCostPico, studioGeneratedTokens, type StudioCostTotals, type StudioModelCall,
  type StudioRunStatus, type StudioRunTotals, type StudioStepTotals, type StudioStepTotalsStatus, type StudioTokenTotals
} from "@omega/studio-protocol";
import { StudioCallSteps } from "./call-steps.js";
import { StudioStepMarks } from "./step-marks.js";

export interface StudioTotalsInput {
  readonly runId: string;
  /** The run's status as every view shows it. */
  readonly status: StudioRunStatus;
  readonly events: ReadonlyArray<{ readonly seq: number; readonly event: JsonObject }>;
  /**
   * Each wait for a person: when the run began waiting, when it was decided (null: still waiting) and the step it
   * waits in (a step with an open wait shows `waiting`, as the run does, never `running`).
   */
  readonly waits: ReadonlyArray<{ readonly since: string; readonly until: string | null; readonly nodeId?: string }>;
  readonly now: number;
  /** When the run was cut off, where that is known: its time ends then, not with its last event. */
  readonly cutAt?: number | undefined;
  /** Whether the price table has a price for a model now. */
  readonly pricedNow: (model: string) => boolean;
}

type Interval = readonly [number, number];
const LIVE = new Set<string>(["running", "waiting", "paused", "starting"]);

/** Merged, sorted intervals. */
function union(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
  }
  return merged;
}
const length = (intervals: readonly Interval[]) => intervals.reduce((sum, [a, b]) => sum + (b - a), 0);
/** The length of the part of `a` (merged) that lies inside `b` (merged). */
function overlap(a: readonly Interval[], b: readonly Interval[]): number {
  let total = 0;
  for (const [a0, a1] of a) for (const [b0, b1] of b) total += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  return total;
}
const clip = (intervals: readonly Interval[], [from, to]: Interval): Interval[] =>
  intervals.map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const).filter(([a, b]) => b > a);

interface Tally { modelCalls: number; toolIds: Set<string>; input: number; output: number; reasoning: number; total: number; reported: number; pico: bigint;
  priced: number; unpriced: Map<string, { calls: number; reason: "no-price" | "no-usage" }> }
const tally = (): Tally => ({
  modelCalls: 0, toolIds: new Set(), input: 0, output: 0, reasoning: 0, total: 0, reported: 0, pico: 0n, priced: 0, unpriced: new Map()
});

interface Row { readonly nodeId: string; readonly occurrence: number; readonly startedAt: number; endedAt: number | null; lastAt: number;
  status: StudioStepTotalsStatus | undefined; readonly tally: Tally }

function addCall(target: Tally, call: StudioModelCall): void {
  target.modelCalls += 1;
  const usage = call.usage;
  if (usage !== null) {
    target.reported += 1;
    const reasoning = usage.reasoningTokens ?? 0;
    target.input += usage.inputTokens ?? 0;
    target.output += usage.outputTokens ?? 0;
    target.reasoning += reasoning;
    target.total += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + reasoning;
  }
  // A cost that is not a finite number cannot become whole picodollars: the call counts as unpriced.
  const pico = call.costUsd === null ? NaN : studioCostPico(call.costUsd);
  if (Number.isFinite(pico)) { target.pico += BigInt(pico); target.priced += 1; return; }
  const reason = usage === null || usage.inputTokens === null || studioGeneratedTokens(usage) === null ? "no-usage" : "no-price";
  const key = `${reason} ${call.model}`;
  const seen = target.unpriced.get(key);
  target.unpriced.set(key, { calls: (seen?.calls ?? 0) + 1, reason });
}

function tokensOf(t: Tally): StudioTokenTotals {
  return { input: t.input, output: t.output, reasoning: t.reasoning, total: t.total, reportedCalls: t.reported };
}
function costOf(t: Tally, pricedNow: (model: string) => boolean): StudioCostTotals {
  return {
    usd: t.priced === 0 ? null : Number(t.pico) / STUDIO_PICO_PER_USD, pricedCalls: t.priced,
    unpriced: [...t.unpriced].map(([key, item]) => {
      const model = key.slice(key.indexOf(" ") + 1);
      return { model, calls: item.calls, reason: item.reason, pricedNow: pricedNow(model) };
    })
  };
}

const stepEnd: Readonly<Record<string, StudioStepTotalsStatus>> = {
  "workflow.step.finished": "succeeded", "workflow.step.failed": "failed", "workflow.step.waiting": "waiting"
};

export function studioRunTotals(input: StudioTotalsInput): StudioRunTotals {
  const live = LIVE.has(input.status);
  const run = tally();
  const rows: Row[] = [];
  const placed = new StudioCallSteps<Row>();
  const marks = new StudioStepMarks();
  const attempts = new Map<string, [number, number]>();
  const modelTallies = new Map<string, Tally>();
  let start = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let latestAttempt: string | undefined;
  for (const { event } of input.events) {
    placed.see(event);
    const at = Date.parse(String(event.timestamp));
    if (!Number.isFinite(at)) continue;
    start = Math.min(start, at);
    last = Math.max(last, at);
    const root = typeof event.workflowRunId === "string" ? event.workflowRunId : latestAttempt ?? "";
    const span = attempts.get(root);
    attempts.set(root, span === undefined ? [at, at] : [Math.min(span[0], at), Math.max(span[1], at)]);
    latestAttempt = root;
    const kind = String(event.kind);
    for (const { mark, nodeId, key, status } of marks.of(event)) {
      if (mark === "started") {
        const occurrence = rows.filter((row) => row.nodeId === nodeId).length + 1;
        const row: Row = { nodeId, occurrence, startedAt: at, endedAt: null, lastAt: at, status: undefined, tally: tally() };
        rows.push(row);
        placed.started(nodeId, row, key);
        continue;
      }
      const row = placed.openStep(key);
      if (row === undefined) continue;
      const step = event.step as { status?: unknown } | undefined;
      const stepStatus = step !== undefined && Object.hasOwn(step, "status") ? step.status : undefined;
      row.lastAt = Math.max(row.lastAt, at);
      row.endedAt = at;
      // A step its worker's exit stopped is Interrupted (Continue finishes it), never Failed: the page says the same.
      row.status = status ?? (stepStatus === "failed" ? (isStudioInterruptedStep(event.step as { status?: unknown; error?: unknown } | undefined) ? "interrupted" : "failed")
        : stepStatus === "waiting" ? "waiting" : stepEnd[kind]);
      placed.ended(key);
    }
    if (typeof event.nodeId !== "string" || event.nodeId === "" || kind === "workflow.step.started" || kind in stepEnd) continue;
    // The step this event happened in: the one path every call is placed by (call-steps.ts).
    const row = placed.ownerOf(event);
    if (row !== undefined && row.endedAt === null) row.lastAt = Math.max(row.lastAt, at);
    if (kind === STUDIO_MODEL_CALL_EVENT_KIND) {
      const call = (event.metadata as { modelCall?: StudioModelCall } | undefined)?.modelCall;
      if (call === undefined) continue;
      let modelTally = modelTallies.get(call.model);
      if (modelTally === undefined) {
        modelTally = tally();
        modelTallies.set(call.model, modelTally);
      }
      addCall(modelTally, call);
      addCall(run, call);
      if (row !== undefined) addCall(row.tally, call);
    } else if (kind === "studio.tool.started" || kind === "studio.tool.finished") {
      const callId = (event.metadata as { toolCall?: { callId?: unknown } } | undefined)?.toolCall?.callId;
      if (typeof callId !== "string") continue;
      run.toolIds.add(callId);
      row?.tally.toolIds.add(callId);
    }
  }
  if (input.cutAt !== undefined && latestAttempt !== undefined && input.cutAt > last) {
    last = input.cutAt;
    attempts.get(latestAttempt)![1] = last;
    for (const row of rows) if (row.endedAt === null) row.lastAt = Math.max(row.lastAt, last);
  }
  const empty = !Number.isFinite(start);
  const from = empty ? input.now : start;
  const to = empty ? input.now : live ? Math.max(input.now, last) : last;
  const wall: Interval = [from, to];
  if (live && latestAttempt !== undefined) attempts.set(latestAttempt, [attempts.get(latestAttempt)![0], to]);
  const active = union(clip([...attempts.values()], wall));
  const waitIntervals = input.waits.flatMap(({ since, until }) => {
    const a = Date.parse(since);
    const b = until === null ? to : Date.parse(until);
    return Number.isFinite(a) && Number.isFinite(b) ? [[a, b] as const] : [];
  });
  const human = union(clip(waitIntervals, wall));
  const waitingIn = new Set(input.waits.flatMap(({ until, nodeId }) => (until === null && nodeId !== undefined ? [nodeId] : [])));
  const humanWaitMs = length(human);
  const agentMs = length(active) - overlap(active, human);
  const wallMs = to - from;
  const steps: StudioStepTotals[] = rows.map((row) => {
    const end = row.endedAt ?? (live ? to : row.lastAt);
    const span: Interval[] = union([[row.startedAt, end]]);
    const waited = overlap(span, human);
    return {
      nodeId: row.nodeId, occurrence: row.occurrence,
      status: row.status ?? (!live ? "interrupted" : row.endedAt === null && waitingIn.has(row.nodeId) ? "waiting" : "running"),
      startedAt: new Date(row.startedAt).toISOString(),
      endedAt: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
      agentMs: length(span) - waited, humanWaitMs: waited,
      modelCalls: row.tally.modelCalls, toolCalls: row.tally.toolIds.size, tokens: tokensOf(row.tally), cost: costOf(row.tally, input.pricedNow)
    };
  });
  return {
    runId: input.runId, status: input.status, live,
    startedAt: empty ? null : new Date(from).toISOString(), endedAt: live || empty ? null : new Date(to).toISOString(),
    wallMs, agentMs, humanWaitMs, idleMs: Math.max(0, wallMs - agentMs - humanWaitMs), waits: waitIntervals.filter(([a, b]) => b > from && a < to).length,
    modelCalls: run.modelCalls, toolCalls: run.toolIds.size, models: [...modelTallies.keys()],
    byModel: Array.from(modelTallies, ([model, t]) => ({ model, calls: t.modelCalls, tokens: tokensOf(t), cost: costOf(t, input.pricedNow) })),
    tokens: tokensOf(run), cost: costOf(run, input.pricedNow), steps
  };
}
