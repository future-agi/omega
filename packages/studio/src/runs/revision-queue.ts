// Old-code reconstruction of accepted queued runs. Reached only with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off), a runtime
// identity and a revision digest (http/server.ts); the durable record and its takeover are store/revision-work.ts.
import type { StudioDurability, StudioRunRequest } from "@omega/studio-protocol";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioServerState } from "../routes/route.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { adoptRevisionQueue } from "../store/revision-work.js";
import { studioScheduler, type StudioExecutionStarter } from "./schedule.js";

/**
 * At start: takes over the queued runs this server's code (`revisionDigest`) accepted whose owner is gone, and queues them here
 * again with their accepted requests and the execution context this code builds for each run (`contextOf`). Waits for
 * failure settlement if an adopted run cannot be rebuilt. Returns the adopted ids.
 */
export async function reconstructRevisionQueue(state: StudioServerState, start: StudioExecutionStarter, runtime: RuntimeIdentity, revisionDigest: string,
  server: string, contextOf: (runId: string) => Promise<StudioExecutionContext>): Promise<string[]> {
  const scheduler = studioScheduler(state, start);
  const queuedBy = { pid: process.pid, server };
  const external = state.devStore.runStoreExternal;
  // SQLite: the work row's owner and the run's queuedBy move in one write. A run store URL: the work row's owner moves in the
  // Postgres gate (it is the ownership), and the policy's queuedBy follows after the commit, as advice.
  const adopted = external ? await state.devStore.runStore.index.adoptRevisionQueue(runtime, revisionDigest, queuedBy)
    : adoptRevisionQueue(state.devStore.sqlite, runtime, revisionDigest, queuedBy);
  if (external) {
    for (const { runId, request } of adopted) {
      state.devStore.policies.set({ runId, createdAt: request.createdAt, ...state.devStore.policies.get(runId), queuedBy: { ...queuedBy, runtime } });
    }
  }
  for (const { runId, request } of adopted) {
    const run = {
      runId, threadId: (external ? (await state.devStore.records.threads.linkOf(runId))?.threadId : state.devStore.threads.linkOf(runId)?.threadId) ?? null, createdAt: request.createdAt, request: request.request as StudioRunRequest,
      afterThread: request.afterThread, ...(request.startAfter === undefined ? {} : { startAfter: request.startAfter }),
      ...(request.durability === undefined ? {} : { durability: request.durability as StudioDurability })
    };
    try {
      const { admitContinuation: _admit, ...context } = await contextOf(runId);
      scheduler.restore({ ...run, execution: { ...context, runtime } });
    } catch (error) {
      await scheduler.restore({ ...run, execution: { runtime } as StudioExecutionContext }, { error }); // Ending it reads only its owner runtime.
    }
  }
  return adopted.map((work) => work.runId);
}
