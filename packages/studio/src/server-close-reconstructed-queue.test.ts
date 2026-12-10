import { expect, it } from "vitest";
import { StudioRunRegistry } from "./active-runs.js";
import type { StudioServerState } from "./routes/route.js";
import { reconstructRevisionQueue } from "./runs/revision-queue.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it("joins a failed adopted run's asynchronous ending during shutdown", async () => {
  const entered = latch(), release = latch(), finished = latch();
  const events: string[] = [];
  const registry = new StudioRunRegistry();
  const runtime = { deploymentId: "reconstruct-drain", revision: 1, runtimeId: "owner", incarnation: "boot-1" };
  const runId = "adopted-run";
  const at = "2025-06-01T00:00:00Z";
  const state = {
    reads: { registry },
    devStore: {
      runStoreExternal: true,
      policies: new Map(),
      records: { threads: { linkOf: async () => undefined } },
      runStore: { index: {
        adoptRevisionQueue: async () => [{ runId, request: { createdAt: at, request: { input: "work" }, afterThread: false } }],
        endQueuedRevision: async (id: string, _runtime: unknown, status: string) => {
          expect([id, status]).toEqual([runId, "failed"]);
          entered.release();
          await release.promise;
          events.push("ending completed");
          finished.release();
          return true;
        }
      } }
    }
  } as unknown as StudioServerState;
  const reconstruction = reconstructRevisionQueue(state, () => { throw new Error("run must not start"); }, runtime,
    "test-digest", "server", async () => { throw new Error("recorded workflow is unavailable"); });
  await entered.promise;
  registry.abort();
  const drained = Promise.all([registry.drain(2_000), reconstruction]).then(() => { events.push("shutdown drained"); });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.release();
    await Promise.all([drained, finished.promise]);
    expect(events).toEqual(["ending completed", "shutdown drained"]);
  } finally {
    release.release();
    await drained;
  }
});
