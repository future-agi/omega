// Starting one experiment row's run under the server's run limit: one concern. A row's run is an ordinary Studio
// run, so it honours `--max-concurrent-runs` as a run request does (threads/run-start.ts, runs/schedule.ts): with a
// free slot it starts at once; without one it is accepted `queued` (its id, index row, link and policy from that
// moment, so it is listed, streamed and cancelled like any queued run) and starts when a slot frees, behind the
// runs accepted before it. Either way the row waits until the run has stopped executing.

import { createId } from "@omega/core";
import type { StudioRunRequest, StudioRunStatus } from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import { assertServerChatTurn } from "../chat/server-turns.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import type { StudioServerState } from "../routes/route.js";
import { studioScheduler, takePlace } from "../runs/schedule.js";
import type { StudioThreadRow } from "../threads/thread-store.js";

const POLL_MS = 100;
/** A queued row run has not stopped executing while it waits for a slot or runs. */
const EXECUTING: ReadonlySet<StudioRunStatus | undefined> = new Set<StudioRunStatus | undefined>(["queued", "running"]);

/** How a row's run went: it stopped executing (ended, or stopped for a person), Studio closed, or the experiment was cancelled. */
export type StudioRowRunEnd = "stopped" | "closed-before-start" | "cancelled";

export interface StudioRowRunOptions {
  /** For scoped experiments: stamped thread that owns every row run of this experiment so the tenant can inspect them. */
  readonly scopeThread?: StudioThreadRow;
  /** Experiment cancellation signal. */
  readonly signal?: AbortSignal;
}

/**
 * Runs a row's request until it stops executing. `onRunId` is told the run's id once, as soon as it has one: at the
 * run's first event, or when it is queued. A run started at once rejects as its execution does.
 */
export async function runExperimentRow(
  state: StudioServerState,
  execution: StudioExecutionContext,
  entryId: string,
  request: StudioRunRequest,
  onRunId: (runId: string) => void,
  options: StudioRowRunOptions = {}
): Promise<StudioRowRunEnd> {
  if (options.signal?.aborted) return "cancelled";
  // Rows after the first start in the background, outside startExperiment's admission lease: on a ledger with no synchronous
  // read (Postgres) read the shared row afresh, so a peer's stop refuses the row now rather than at the next sweep tick.
  const stop = state.controls.deploymentStop, binding = stop.sharedBinding();
  if (binding !== undefined && binding.ledger.sync === undefined) await stop.refresh(); // SQLite reads in assertRunning: no await.
  stop.assertRunning();
  assertServerChatTurn(request.input);
  const scopeThread = options.scopeThread;
  const threadId = scopeThread?.id ?? null;
  // On a run store URL the run's link is written in Postgres with its run (the hooks await it), not the SQLite file.
  const link = (runId: string, createdAt: string): void | Promise<void> => {
    if (state.devStore.runStoreExternal) {
      const write = scopeThread === undefined
        ? state.devStore.records.threads.link({ runId, threadId: null, entryId, createdAt })
        : state.devStore.records.threads.recordRun({ runId, threadId, entryId, createdAt }, { create: scopeThread });
      return write.then(() => onRunId(runId));
    }
    if (scopeThread !== undefined && state.devStore.threads.get(scopeThread.id) === undefined) {
      state.devStore.threads.create(scopeThread);
    }
    state.devStore.threads.link({ runId, threadId, entryId, createdAt });
    onRunId(runId);
  };
  const scheduler = studioScheduler(state, startStudioExecution);
  const place = takePlace(scheduler, { afterThread: false });
  if (place !== undefined) {
    try {
      const started = startStudioExecution(execution, { kind: "run", request }, { onRunId: (runId) => { place(); return link(runId, new Date().toISOString()); } });
      await started.completed;
    } finally { place(); }
    return options.signal?.aborted ? "cancelled" : "stopped";
  }
  const runId = createId("workflow_run");
  const createdAt = new Date().toISOString();
  const linked = link(runId, createdAt);
  if (linked !== undefined) await linked;
  // As a queued run request's: a server that stops leaves it to the next start, which cancels it.
  state.devStore.policies.set({ runId, queuedBy: { pid: process.pid, server: execution.server, ...(execution.incarnation === undefined ? {} : { incarnation: execution.incarnation }) }, createdAt });
  await scheduler.enqueue({ runId, threadId, createdAt, execution, request, afterThread: false });
  for (;;) {
    const status = (await runRow(state.devStore.runStore.index, runId))?.status;
    if (!EXECUTING.has(status)) return options.signal?.aborted ? "cancelled" : "stopped";
    if (options.signal?.aborted) return "cancelled";
    if (status === "queued" && state.reads.registry.closing) return "closed-before-start";
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
