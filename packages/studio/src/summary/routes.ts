// `GET /studio/v1/runs/{runId}/totals`: the run line's numbers (run-totals.ts) from the run's event log, its waits for
// a person (every interrupt row of the run: approvals, waits, pause points and tool calls) and the price table, with
// the run's status as every view shows it (`waiting` while a tool call waits for a person). A run Studio's event log
// does not hold (one an older omega dev or another tool recorded) is read from the events its core record kept.

import { studioShownRunStatus, type StudioCostTotals, type StudioRunStatus, type StudioRunTotals, type StudioRunView } from "@omega/studio-protocol";
import type { StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { JsonObject } from "@omega/core";
import type { StudioRoute, StudioServerState } from "../routes/route.js";
import { runIdOf } from "../routes/runs.js";
import { readAskedRun } from "../runs/read-asked-run.js";
import { readRunView } from "../threads/run-views.js";
import { isToolWaitRow, readRunInterruptRows } from "../calls/tool-waits.js";
import { reviewerNotesForRun, type StudioReviewerNotes } from "../content-lane/reviewer-notes.js";
import { studioRunTotals } from "./run-totals.js";

/**
 * When each of a run's waits for a person ended: its decision, the moment the run went on without one, or null while it
 * waits. A question, an approval or a pause point holds the whole run, so it was over at the latest when the run's next
 * attempt began: its row can say so later (the receipt of the run's own resume call is written when the run has ended) or
 * not yet (nobody has read the questions since). A tool call's wait holds only its step and ends with its decision.
 */
function studioWaitEnds(status: StudioRunStatus, events: ReadonlyArray<{ readonly event: JsonObject }>): (row: StudioInterruptRow) => string | null {
  const starts = events.flatMap(({ event }) => event.kind === "workflow.started" && typeof event.timestamp === "string" ? [event.timestamp] : []);
  const stands = status === "waiting" || status === "paused";
  return (row) => {
    const ended = row.resolution !== null ? row.resolution.resolvedAt : row.status === "withdrawn" ? row.updatedAt : null;
    if (row.kind === "tool" || (ended === null && stands)) return ended;
    const since = Date.parse(studioWaitStart(row)), wentOn = starts.find((at) => Date.parse(at) > since);
    return wentOn !== undefined && (ended === null || Date.parse(wentOn) < Date.parse(ended)) ? wentOn : ended;
  };
}

/** The events a run's core record kept, in order, for a run with no event log. */
async function recordEvents(state: StudioServerState, runId: string): Promise<Array<{ seq: number; event: JsonObject }>> {
  const record = (await state.devStore.runs.get(runId)) ?? (await state.reads.legacy?.get(runId));
  return (record?.streamEvents ?? []).map((event, index) => ({ seq: index + 1, event }));
}

/** What a run's totals are read from, and the totals: the run view, the shown status, its events and waits. */
export interface StudioRunTotalsRead {
  readonly view: StudioRunView;
  readonly status: StudioRunStatus;
  readonly events: ReadonlyArray<{ readonly seq: number; readonly event: JsonObject }>;
  readonly waits: readonly StudioInterruptRow[];
  /** When a wait of `waits` ended; null while it waits. */
  readonly waitEnd: (row: StudioInterruptRow) => string | null;
  readonly totals: StudioRunTotals;
  /** The moment the totals were read at (a live run's time runs to it). */
  readonly now: number;
}

/** A run's measured totals and the unprojected inputs the trace tree uses to build its structure. */
export async function readStudioRunTotals(state: StudioServerState, runId: string, now = Date.now()): Promise<StudioRunTotalsRead> {
  const asked = await readAskedRun(state, runId);
  const view = asked?.view ?? await readRunView(state, runId, "seed", "row");
  const waits = await readRunInterruptRows(state.controls?.interrupts, runId);
  const status = studioShownRunStatus(view.status, waits.some(isToolWaitRow));
  const prices = state.calls.prices;
  const logged = asked?.events ?? await state.devStore.runStore.events.list(runId);
  // The totals and trace tree group and parse these events before projecting any display text.
  const events = asked !== undefined || logged.length > 0 ? logged : await recordEvents(state, runId);
  const waitEnd = studioWaitEnds(view.status, events);
  const totals = studioRunTotals({
    runId, status, events, now,
    waits: waits.map((row) => ({ since: studioWaitStart(row), until: waitEnd(row), nodeId: row.nodeId })),
    pricedNow: (model) => prices.priceOf(model) !== undefined
  });
  return { view, status, events, waits, waitEnd, totals, now };
}

/** When a wait for a person began: when the run began waiting at it. */
export function studioWaitStart(row: StudioInterruptRow): string {
  return row.since || row.createdAt;
}

/** Mask only displayed model labels, after costs have been grouped by their actual model IDs. */
export function projectStudioCostLabels(cost: StudioCostTotals, notes: StudioReviewerNotes): StudioCostTotals {
  return { ...cost, unpriced: cost.unpriced.map((row) => ({ ...row, model: notes.redact(row.model) })) };
}

function projectStudioTotalsLabels(totals: StudioRunTotals, notes: StudioReviewerNotes): StudioRunTotals {
  return {
    ...totals, models: totals.models.map(notes.redact), cost: projectStudioCostLabels(totals.cost, notes),
    ...(totals.byModel === undefined ? {} : { byModel: totals.byModel.map((row) => ({ ...row, model: notes.redact(row.model), cost: projectStudioCostLabels(row.cost, notes) })) }),
    steps: totals.steps.map((row) => ({ ...row, cost: projectStudioCostLabels(row.cost, notes) }))
  };
}

export const totalsRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/runs/{runId}/totals", group: "api", operationId: "getRunTotals",
    handle: async (context) => {
      const runId = runIdOf(context);
      const { totals } = await readStudioRunTotals(context.state, runId);
      const notes = await reviewerNotesForRun(context.state, runId);
      context.reply.json(200, notes === undefined ? totals : projectStudioTotalsLabels(totals, notes));
    }
  }
];
