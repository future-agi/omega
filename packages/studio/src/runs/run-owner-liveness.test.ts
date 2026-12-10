// With lease liveness on (A7 slice a1: runs/runtime-leases.ts), every place that decides whether a run's owner is alive
// asks the owner's incarnation lease first, not only interrupted recovery. Two replicas share one SQLite file and one
// PID (each runs as PID 1 in its own container; here both are this process), and the owner's server is not registered
// in this process: the PID probe alone would call a live peer gone. A live lease keeps the peer's run and its pending
// tool call; an ended lease lets them be recovered as before.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { incarnation, replicaOwner } from "../../fixtures/run-store-contract-leases.js";
import { started } from "../../fixtures/run-store-contract-support.js";
import { setupInterruptSchema } from "../interrupts/interrupt-store.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioToolApprovals } from "../tool-approvals/registry.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import { studioRunSummarySync } from "./run-view.js";

const MINUTE = 60_000;
const NOW = "2026-11-18T00:00:00.000Z";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Two replicas on one SQLite file, both opened with the given lease liveness. */
async function replicas(runtimeLeaseLiveness: boolean): Promise<readonly [StudioDevStore, StudioDevStore]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-owner-liveness-"));
  const location = path.join(dir, "studio.sqlite");
  const a = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  const b = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  cleanups.push(async () => { b.close(); a.close(); await rm(dir, { recursive: true, force: true }); });
  setupInterruptSchema(a.sqlite);
  return [a, b];
}

/** Replica A registers its lease and starts run `id`, owned by A's incarnation; the lease's sequence. */
function startOnA(a: StudioDevStore, id: string): number {
  const replicaA = incarnation("a");
  const sequence = a.index.revisionOwnership.register(replicaA, MINUTE);
  a.index.start(started(id), replicaOwner(`${id}-1`, replicaA));
  return sequence;
}

/** Marks A's server live in this process, so the PID probe alone would call A alive: only the lease can say gone. */
function probeSaysAlive(): void {
  cleanups.push(registerLiveStudioServer(replicaOwner("probe", incarnation("a")).server));
}

/** A pending tool call of run `id`, recorded the way a tool ask records one; replica B has no waiter on it. */
function pendingToolCall(store: StudioDevStore, id: string): string {
  return interruptsOf(store).store.upsert({
    runId: id, workflowId: "flow", kind: "tool", nodeId: "agent", label: "write_file", key: "call-1", checkpointId: "c1",
    reason: "destructive", input: { file: "a.txt" }, answerSchema: null, breakpoint: null,
    tool: { toolName: "write_file", callId: "call-1", inputSchema: null, tag: null, risk: "high" }, expiresAt: null, since: NOW
  }, NOW).id;
}

function interruptsOf(store: StudioDevStore): StudioInterrupts {
  return new StudioInterrupts({
    db: store.sqlite, runs: store.runs, index: store.runStore.index, clock: () => new Date(NOW), link: () => ({ threadId: null, entryId: null })
  });
}

async function withdrawOrphansOn(store: StudioDevStore): Promise<void> {
  const interrupts = interruptsOf(store);
  await new StudioToolApprovals(interrupts, store.runStore.index, () => new Date(NOW)).withdrawOrphans();
}

const statusOf = (store: StudioDevStore, id: string) => store.index.get(id)?.status;
const rowStatus = (store: StudioDevStore, interruptId: string) =>
  store.sqlite.prepare("SELECT status FROM studio_interrupts WHERE id = ?").get(interruptId)?.status;

describe("run-owner liveness with lease liveness on", () => {
  it("thread deletion on a peer does not interrupt a live-lease run", async () => {
    const [a, b] = await replicas(true);
    startOnA(a, "peer");
    // studioRunSummarySync is what thread deletion (routes/threads.ts) reads the last run with, inside its write.
    expect(studioRunSummarySync(b.index, "peer", undefined)?.status).toBe("running");
    expect(statusOf(a, "peer")).toBe("running");
    expect(a.index.get("peer")?.owner?.attempt).toBe("peer-1");
  });

  it("thread deletion on a peer recovers the run once its lease ended", async () => {
    const [a, b] = await replicas(true);
    const sequence = startOnA(a, "ended");
    a.index.revisionOwnership.revoke(incarnation("a"), sequence);
    probeSaysAlive();
    expect(studioRunSummarySync(b.index, "ended", undefined)?.status).toBe("interrupted");
    expect(statusOf(a, "ended")).toBe("interrupted");
  });

  it("withdrawOrphans keeps a live-lease peer run's pending tool call", async () => {
    const [a, b] = await replicas(true);
    startOnA(a, "peer");
    const interruptId = pendingToolCall(a, "peer");
    await withdrawOrphansOn(b);
    expect(rowStatus(a, interruptId)).toBe("pending");
    expect(statusOf(a, "peer")).toBe("running");
  });

  it("withdrawOrphans withdraws the pending tool call once the peer's lease ended", async () => {
    const [a, b] = await replicas(true);
    const sequence = startOnA(a, "ended");
    const interruptId = pendingToolCall(a, "ended");
    a.index.revisionOwnership.revoke(incarnation("a"), sequence);
    probeSaysAlive();
    await withdrawOrphansOn(b);
    expect(rowStatus(a, interruptId)).not.toBe("pending");
  });

  it("an incarnation with no lease row falls back to the PID probe at every site", async () => {
    const [a, b] = await replicas(true);
    // No lease registered: the owner's PID is this process's and its server is not live here, so it is gone.
    a.index.start(started("unleased"), replicaOwner("unleased-1", incarnation("a")));
    const interruptId = pendingToolCall(a, "unleased");
    await withdrawOrphansOn(b);
    expect(rowStatus(a, interruptId)).not.toBe("pending");
    expect(studioRunSummarySync(b.index, "unleased", undefined)?.status).toBe("interrupted");
  });

  it("an incarnation with no lease row is kept at every site while the PID probe says alive", async () => {
    const [a, b] = await replicas(true);
    probeSaysAlive();
    a.index.start(started("probed"), replicaOwner("probed-1", incarnation("a")));
    const interruptId = pendingToolCall(a, "probed");
    await withdrawOrphansOn(b);
    expect(rowStatus(a, interruptId)).toBe("pending");
    expect(studioRunSummarySync(b.index, "probed", undefined)?.status).toBe("running");
  });
});
