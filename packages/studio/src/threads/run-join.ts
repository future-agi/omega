// Waiting for a run to stop executing: one concern. A run executing in this server is awaited through its
// live projection; one a peer process sharing the dev store executes, or one still queued, is polled in the
// index until its owner lets go (or is found gone, which marks it interrupted). Stops early when the caller goes away.

import { runRow } from "../runs/run-row.js";
import { recoverInterruptedRun } from "../runs/interrupted-recovery.js";
import type { StudioServerState } from "../routes/route.js";

const PEER_POLL_MS = 250;

export async function joinStudioRun(state: StudioServerState, runId: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    if (signal.aborted) return;
    const active = state.reads.registry.active.get(runId);
    if (active !== undefined) {
      await new Promise<void>((resolve) => {
        const stop = active.listen({ event: () => undefined, finish: () => resolve() });
        signal.addEventListener("abort", () => { stop(); resolve(); }, { once: true });
      });
      // The attempt's own bookkeeping (registry, index) completes right after its listeners hear the end.
      await new Promise((resolve) => setImmediate(resolve));
      continue;
    }
    const entry = await runRow(state.devStore.runStore.index, runId);
    if (entry === undefined || (entry.status !== "running" && entry.status !== "queued") || await recoverInterruptedRun(state.devStore.runStore.index, entry)) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, PEER_POLL_MS);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
    });
  }
}

/** An AbortSignal that fires when the client of `res` disconnects before the response ends. */
export function clientGone(res: import("node:http").ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed && !res.writableFinished) controller.abort();
  res.once("close", () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}
