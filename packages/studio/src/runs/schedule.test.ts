// The orphan queued-run sweep keeps running while the server is up: it is not tied to a restart or to any
// recovery phase. Deterministic fixtures over two SQLite connections to one store.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import * as schedule from "./schedule.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const AT = "2026-11-16T00:00:00.000Z";
const SWEEP_MS = 20;
const old: RuntimeIdentity = { deploymentId: "sweep-deployment", revision: 1, runtimeId: "old", incarnation: "boot-1" };
const next: RuntimeIdentity = { ...old, revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
const workflow: AgentWorkflow = {
  id: "sweep-flow", name: "Sweep flow", entryNodeIds: ["input"], outputNodeId: "output",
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
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-orphan-sweep-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const one = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => one.close());
  const two = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  cleanups.push(() => two.close());
  one.revisionOwnership.register(old, 300_000);
  expect(one.revisionOwnership.activate(old, 0, 1)).toBe(1);
  two.revisionOwnership.register(next, 300_000);
  expect(two.revisionOwnership.activate(next, 1, 1)).toBe(2);
  return { one, two };
}
async function serve(store: StudioDevStore, runtime: RuntimeIdentity) {
  // A variable, not a literal: the RED commit collects against the unmodified option type.
  const options = { fixture, devStore: store, runtime, orphanSweepIntervalMs: SWEEP_MS, queuedRunsOnRestart: "cancel" }; // The default adopts (queued-restart.test.ts).
  const server = await startStudioServer(options as StudioServerOptions);
  cleanups.push(() => server.close());
  return server;
}
function seed(store: StudioDevStore, id: string, server: string, runtime?: RuntimeIdentity) {
  store.index.queue({ id, workflowId: workflow.id, workflow, input: { input: "later" }, createdAt: AT });
  store.policies.set({ runId: id, queuedBy: { pid: process.pid, server, ...(runtime === undefined ? {} : { runtime }) }, createdAt: AT });
}
const expire = (store: StudioDevStore, runtime: RuntimeIdentity) =>
  store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(runtime));
const lease = (store: StudioDevStore, runtime: RuntimeIdentity) =>
  store.sqlite.prepare("SELECT * FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(runtime));
const ticks = (count: number) => new Promise((resolve) => setTimeout(resolve, SWEEP_MS * count));

describe("orphan queued-run sweep while the server runs", () => {
  it("Queue skipped while predecessor lease lives is cancelled/notified after expiry without successor restart", async () => {
    const { one, two } = await pair();
    const owner = "predecessor-queue-server";
    cleanups.push(registerLiveStudioServer(owner));
    seed(one, "predecessor-queue", owner, old);
    await serve(two, next);
    await ticks(3);
    expect(one.index.get("predecessor-queue")?.status).toBe("queued"); // Its lease lives: the start sweep skipped it.
    expect(one.notices.forRun("predecessor-queue")).toHaveLength(0);
    expire(one, old);
    await vi.waitFor(() => expect(one.index.get("predecessor-queue")?.status).toBe("cancelled"), { timeout: 2_000, interval: SWEEP_MS });
    expect(one.notices.forRun("predecessor-queue")).toHaveLength(1);
    expect(JSON.parse(one.notices.forRun("predecessor-queue")[0]!.body).run).toMatchObject({ status: "cancelled", revision: 1 });
  });

  it("No cancellation for live or newly-owned work; repeated ticks are idempotent", async () => {
    const { one, two } = await pair();
    const owner = "live-legacy-server";
    cleanups.push(registerLiveStudioServer(owner));
    seed(one, "live-lease", "lease-owner", old); // Predecessor lease still lives.
    seed(one, "live-legacy", owner); // A legacy queue of a registered, live server.
    const gone: RuntimeIdentity = { ...old, runtimeId: "gone", incarnation: "boot-0" };
    one.revisionOwnership.register(gone, 300_000);
    seed(one, "expired", "expired-owner", gone);
    await serve(two, next);
    seed(two, "newly-owned", "successor", next); // Queued under the current host's own live lease after start.
    seed(one, "started", "started-owner", old);
    one.sqlite.prepare("UPDATE studio_runs SET owner_attempt = 'attempt-1' WHERE id = ?").run("started"); // Taken over.
    await ticks(3);
    for (const id of ["live-lease", "live-legacy", "expired", "newly-owned", "started"]) expect(one.index.get(id)?.status, id).toBe("queued");
    // Only the expired queue's own lease ends; the live owners stay queued through many ticks.
    expire(one, gone);
    await vi.waitFor(() => expect(one.index.get("expired")?.status).toBe("cancelled"), { timeout: 2_000, interval: SWEEP_MS });
    await ticks(5);
    expect(one.notices.forRun("expired")).toHaveLength(1);
    for (const id of ["live-lease", "live-legacy", "newly-owned", "started"]) {
      expect(one.index.get(id)?.status, id).toBe("queued");
      expect(one.notices.forRun(id), id).toHaveLength(0);
    }
  });

  it("Timer closes with server and does not overlap or mutate host authority", async () => {
    const { one, two } = await pair();
    let active = 0, overlapped = false, calls = 0;
    const sweep = schedule.cancelOrphanedQueuedRuns;
    vi.spyOn(schedule, "cancelOrphanedQueuedRuns").mockImplementation((store) => {
      if (active > 0) overlapped = true;
      active += 1; calls += 1;
      try { return sweep(store); } finally { active -= 1; }
    });
    const host = lease(one, next), predecessor = lease(one, old);
    const server = await serve(two, next);
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3), { timeout: 2_000, interval: SWEEP_MS });
    expect(overlapped).toBe(false);
    expect(lease(one, next)).toEqual(host); // The sweep never registers, renews, activates or revokes its own host.
    expect(lease(one, old)).toEqual(predecessor); // Nor a live predecessor's.
    await server.close();
    const closed = calls;
    await ticks(5);
    expect(calls).toBe(closed);
  });
});
