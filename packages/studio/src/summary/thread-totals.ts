// `GET /studio/v1/threads/{threadId}/totals`: one concern. A conversation's numbers are its runs' own totals added up
// (never a second reading of the events), so the thread's line and each turn's run line cannot disagree. Money is
// summed in whole picodollars (bigint), like a run's; the calls left unpriced keep their model and reason, merged across turns.

import { threadFromRecords } from "../threads/thread-lookup.js";
import { STUDIO_THREAD_TOTALS_MAX_RUNS, StudioProtocolError, type StudioRunTotals, type StudioThreadTotals } from "@omega/studio-protocol";
import type { StudioRoute } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { threadFromState } from "../threads/run-start.js";
import { sumAsked, sumCalls } from "./call-sums.js";
import { readStudioRunTotals } from "./routes.js";

/** The most runs the route reads. A test seam: tests lower it instead of starting hundreds of runs. */
export const threadTotalsLimit = { maxRuns: STUDIO_THREAD_TOTALS_MAX_RUNS };

/**
 * The thread's totals from its runs' totals, in the order the runs are given. A live run (running or waiting) is left
 * out of every sum and counted in `running`; `truncated` is whether older runs were not read at all.
 */
export function sumThreadTotals(threadId: string, read: readonly StudioRunTotals[], truncated = false): StudioThreadTotals {
  const runs = read.filter((run) => !run.live);
  let wallMs = 0, agentMs = 0, humanWaitMs = 0;
  for (const run of runs) { wallMs += run.wallMs; agentMs += run.agentMs; humanWaitMs += run.humanWaitMs; }
  const { modelCalls, toolCalls, tokens, cost } = sumCalls(runs);
  const asked = sumAsked(runs.flatMap((run) => run.asked === undefined ? [] : [run.asked]));
  return {
    threadId, turns: runs.length, truncated, running: read.length - runs.length, wallMs, agentMs, humanWaitMs, modelCalls, toolCalls, tokens, cost, ...(asked === undefined ? {} : { asked })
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
