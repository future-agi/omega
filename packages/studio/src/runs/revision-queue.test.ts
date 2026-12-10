// Accepted queue persistence and old-code reconstruction. Two StudioDevStore connections on one SQLite file
// stand in for two processes of one deployment. With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off), with a runtime identity and a
// revision digest, an accepted queued run is durable accepted work before its 202, a cutover leaves every one of them
// accounted for, and only a process running the same code (the same revision digest) reconstructs it. Flag off: as today.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import * as execution from "../run-execution.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { readRevisionWork } from "../store/revision-work.js";
import { cancelOrphanedQueuedRuns } from "./schedule.js";

const work = () => import("../store/revision-work.js") as Promise<Record<string, unknown>>;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "queue-deployment";
const OLD_CODE = "sha256:old-code", NEW_CODE = "sha256:new-code";
const old: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old", incarnation: "boot-1" };
const next: RuntimeIdentity = { ...old, revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
const restarted: RuntimeIdentity = { ...old, incarnation: "boot-3" };
const workflow: AgentWorkflow = {
  id: "queue-flow", name: "Queue flow", entryNodeIds: ["input"], outputNodeId: "output",
  nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-output", source: "input", target: "output" }]
};
const fixture = {
  workflow,
  app: {
    async runWorkflow(): Promise<never> { throw new Error("Queued fixture must not execute"); },
    async resumeWorkflow(): Promise<never> { throw new Error("Queued fixture must not resume"); }
  }
};
async function pair(flag: boolean) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? undefined as unknown as string : "0"); // on = unset (the default), whatever the ambient environment holds; off = =0
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-queue-work-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const one = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => one.close());
  const two = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  cleanups.push(() => two.close());
  one.revisionOwnership.register(old, 300_000);
  expect(one.revisionOwnership.activate(old, 0, 1)).toBe(1);
  return { one, two };
}
async function serve(store: StudioDevStore, runtime: RuntimeIdentity, revisionDigest: string) {
  const handle = await startStudioServer({ fixture, devStore: store, runtime, revisionDigest });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await handle.close(); } };
  cleanups.push(close);
  return { handle, close, client: new StudioClient({ baseUrl: handle.url, token: handle.token }) };
}
/** A process of `runtime` takes admission at `generation` (the previous active runtime drains). */
function elect(store: StudioDevStore, runtime: RuntimeIdentity, generation: number) {
  store.revisionOwnership.register(runtime, 300_000);
  expect(store.revisionOwnership.activate(runtime, generation, 1)).toBe(generation + 1);
}
/** The process of `runtime` is gone: its lease ran out. */
const expire = (store: StudioDevStore, runtime: RuntimeIdentity) =>
  store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(runtime));
const delayed = (input: string) => ({ input, afterSeconds: 3600 });
const workRows = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id FROM studio_revision_work ORDER BY accepted_at, run_id").all();

describe("accepted queue persistence and old-code reconstruction", () => {
  it("cutover accounts for every accepted queued run", async () => {
    const { acceptedQueuedWork } = await work();
    expect(acceptedQueuedWork).toBeTypeOf("function");
    const { one, two } = await pair(true);
    const { client } = await serve(one, old, OLD_CODE);
    const accepted: string[] = [];
    for (const [index, options] of [{}, { idempotencyKey: "queued-key" }, {}].entries()) {
      const run = await client.run(delayed(`later-${index}`), { background: true, ...options });
      expect(run.status).toBe("queued");
      accepted.push(run.id);
      // Durable before the acknowledgement: the other process already reads it, with the code that accepted it.
      expect(readRevisionWork(two.sqlite, run.id)).toMatchObject({
        deploymentId: DEPLOYMENT, runtimeIdentity: runtimeKey(old), admittedGeneration: 1, revisionDigest: OLD_CODE, state: "queued", terminalAt: null
      });
      const saved = JSON.parse(String(two.sqlite.prepare("SELECT request_json FROM studio_revision_work WHERE run_id = ?").get(run.id)?.request_json));
      expect(saved).toMatchObject({ request: { input: `later-${index}` } });
    }
    // Cutover: new code takes admission and starts while the old process drains; nothing it accepted is lost or taken.
    elect(two, next, 1);
    const candidate = await serve(two, next, NEW_CODE);
    expect(candidate.handle.ownedQueuedRunCount).toBe(0);
    const account = () => (acceptedQueuedWork as (db: unknown, deploymentId: string) => Array<{ runId: string; revisionDigest: string }>)(two.sqlite, DEPLOYMENT);
    expect(account().map((row) => [row.runId, row.revisionDigest])).toEqual(accepted.map((id) => [id, OLD_CODE]));
    // Even once the old process is gone, new code does not cancel old code's accepted queue as orphaned.
    expire(two, old);
    expect(cancelOrphanedQueuedRuns(two)).toEqual([]);
    expect(accepted.map((id) => two.index.get(id)?.status)).toEqual(["queued", "queued", "queued"]);
    expect(account().map((row) => row.runId)).toEqual(accepted);
  });

  it("reconstructed queued work retains its old revision digest", async () => {
    const { one, two } = await pair(true);
    const first = await serve(one, old, OLD_CODE);
    const kept = await first.client.run(delayed("kept"), { background: true });
    const soon = await first.client.run({ input: "soon", afterSeconds: 1 }, { background: true });
    const before = readRevisionWork(two.sqlite, kept.id)!;
    await first.close();
    expire(two, old);
    // New code starts after the old process died: it reconstructs none of old code's work and relabels none of it.
    elect(two, next, 1);
    const candidate = await serve(two, next, NEW_CODE);
    expect(candidate.handle.ownedQueuedRunCount).toBe(0);
    expect(readRevisionWork(two.sqlite, kept.id)).toEqual(before);
    await candidate.close();
    // Old code starts again (a new incarnation of revision 1): it reconstructs the queue it accepted, digest and all.
    let dispatched: { readonly input: unknown; readonly runtime: unknown } | undefined;
    vi.spyOn(execution, "startStudioExecution").mockImplementation((context, request) => {
      dispatched = { input: request.kind === "run" ? request.request.input : undefined, runtime: context.runtime };
      throw new Error("fixture dispatch stops after observing the reconstructed start");
    });
    elect(one, restarted, 2);
    const again = await serve(one, restarted, OLD_CODE);
    expect(readRevisionWork(two.sqlite, kept.id)).toEqual({ ...before, runtimeIdentity: runtimeKey(restarted) });
    expect(two.policies.get(kept.id)?.queuedBy).toMatchObject({ runtime: restarted });
    expect(two.index.get(kept.id)?.status).toBe("queued");
    // The reconstructed run starts with the request it was accepted with, under the reconstructing runtime.
    await vi.waitFor(() => expect(dispatched).toEqual({ input: "soon", runtime: restarted }), { timeout: 5_000 });
    expect(readRevisionWork(two.sqlite, soon.id)?.revisionDigest).toBe(OLD_CODE);
    // It is that process's queue now: a cancel ends the run and its accepted work together.
    await again.client.cancel(kept.id);
    expect(two.index.get(kept.id)?.status).toBe("cancelled");
    expect(readRevisionWork(two.sqlite, kept.id)).toMatchObject({ state: "cancelled", revisionDigest: OLD_CODE, terminalAt: expect.any(Number) });
  });

  it("a running server of the same code takes over accepted queued work once its owner's lease ends", async () => {
    const { one, two } = await pair(true);
    const first = await serve(one, old, OLD_CODE);
    const kept = await first.client.run(delayed("kept"), { background: true });
    await first.close();
    // Same code restarts while the old incarnation still holds a live (now draining) lease: nothing to take over yet.
    elect(two, restarted, 1);
    const handle = await startStudioServer({ fixture, devStore: two, runtime: restarted, revisionDigest: OLD_CODE, orphanSweepIntervalMs: 20 });
    cleanups.push(() => handle.close());
    expect(handle.ownedQueuedRunCount).toBe(0);
    expect(readRevisionWork(two.sqlite, kept.id)?.runtimeIdentity).toBe(runtimeKey(old));
    // The old incarnation's lease ends: the running server's sweep takes the work over instead of leaving it queued for good.
    expire(two, old);
    await vi.waitFor(() => expect(handle.ownedQueuedRunCount).toBe(1), { timeout: 5_000 });
    expect(readRevisionWork(two.sqlite, kept.id)).toMatchObject({ runtimeIdentity: runtimeKey(restarted), revisionDigest: OLD_CODE, state: "queued" });
  }, 15_000);

  it("CONTROL: with the flag off an accepted queued run records no accepted work and an expired owner's queue is cancelled as today", async () => {
    const { one, two } = await pair(false);
    const { client } = await serve(one, old, OLD_CODE);
    const run = await client.run(delayed("legacy"), { background: true });
    expect(run.status).toBe("queued");
    expect(workRows(two)).toEqual([]);
    expire(two, old);
    expect(cancelOrphanedQueuedRuns(two)).toEqual([run.id]);
    expect(two.index.get(run.id)?.status).toBe("cancelled");
  });

  it("a single runtime with no revision digest accepts delayed runs with the default on (supersedes review r1 F5's refusal)", async () => {
    const { one, two } = await pair(true);
    const handle = await startStudioServer({ fixture, devStore: one, runtime: old });
    cleanups.push(() => handle.close());
    const run = await new StudioClient({ baseUrl: handle.url, token: handle.token }).run(delayed("undigested"), { background: true });
    expect(run.status).toBe("queued");
    expect(workRows(two)).toEqual([]); // no digest, no fence: nothing to hand over to
  });
});
