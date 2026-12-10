// `GET /studio/v1/threads/{threadId}/totals`: one concern. A conversation's numbers are its runs' own totals added up
// (never a second reading of the events), so the thread's line and each turn's run line cannot disagree. Money is
// summed in whole picodollars (bigint), like a run's; the calls left unpriced keep their model and reason, merged across turns.

import { threadFromRecords } from "../threads/thread-lookup.js";
import { STUDIO_PICO_PER_USD, STUDIO_THREAD_TOTALS_MAX_RUNS, StudioProtocolError, type StudioCostTotals, type StudioRunTotals, type StudioThreadTotals, type StudioTokenTotals } from "@omega/studio-protocol";
import type { StudioRoute } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { threadFromState } from "../threads/run-start.js";
import { readStudioRunTotals } from "./routes.js";

type Unpriced = StudioCostTotals["unpriced"][number];

/** The most runs the route reads. A test seam: tests lower it instead of starting hundreds of runs. */
export const threadTotalsLimit = { maxRuns: STUDIO_THREAD_TOTALS_MAX_RUNS };

/**
 * The thread's totals from its runs' totals, in the order the runs are given. A live run (running or waiting) is left
 * out of every sum and counted in `running`; `truncated` is whether older runs were not read at all.
 */
export function sumThreadTotals(threadId: string, read: readonly StudioRunTotals[], truncated = false): StudioThreadTotals {
  const runs = read.filter((run) => !run.live);
  const tokens = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
  const unpriced = new Map<string, Unpriced>();
  let pico: bigint | null = null;
  let pricedCalls = 0;
  let wallMs = 0, agentMs = 0, humanWaitMs = 0, modelCalls = 0, toolCalls = 0;
  for (const run of runs) {
    wallMs += run.wallMs; agentMs += run.agentMs; humanWaitMs += run.humanWaitMs;
    modelCalls += run.modelCalls; toolCalls += run.toolCalls;
    for (const key of Object.keys(tokens) as Array<keyof StudioTokenTotals>) tokens[key] += run.tokens[key];
    pricedCalls += run.cost.pricedCalls;
    if (run.cost.usd !== null && Number.isFinite(run.cost.usd)) pico = (pico ?? 0n) + BigInt(Math.round(run.cost.usd * STUDIO_PICO_PER_USD));
    for (const row of run.cost.unpriced) {
      const key = JSON.stringify([row.model, row.reason]);
      const before = unpriced.get(key);
      unpriced.set(key, before === undefined ? row : { ...before, calls: before.calls + row.calls, pricedNow: before.pricedNow || row.pricedNow });
    }
  }
  return {
    threadId, turns: runs.length, truncated, running: read.length - runs.length, wallMs, agentMs, humanWaitMs, modelCalls, toolCalls, tokens,
    cost: { usd: pico === null ? null : Number(pico) / STUDIO_PICO_PER_USD, pricedCalls, unpriced: [...unpriced.values()] }
  };
}

export const threadTotalsRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/threads/{threadId}/totals", group: "api", operationId: "getThreadTotals",
    handle: async (context) => {
      const { state } = context;
      const external = state.devStore.runStoreExternal;
      const thread = external ? await threadFromRecords(state, threadIdOf(context)) : threadFromState(state, threadIdOf(context));
      const now = Date.now();
      const all = external ? await state.devStore.records.threads.runsOf(thread.id) : state.devStore.threads.runsOf(thread.id);
      const newest = all.slice(Math.max(0, all.length - threadTotalsLimit.maxRuns));
      const runs: StudioRunTotals[] = [];
      for (const runId of newest) {
        try { runs.push((await readStudioRunTotals(context.state, runId, now)).totals); } catch (error) {
          // A link to a run with no stored record is skipped; any other failure still fails the route.
          if (!(error instanceof StudioProtocolError) || error.status !== 404) throw error;
        }
      }
      context.reply.json(200, sumThreadTotals(thread.id, runs, newest.length < all.length));
    }
  }
];
