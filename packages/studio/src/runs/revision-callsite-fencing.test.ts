// Call-site specifications over two real connections to one StudioDevStore SQLite file.
// No store/index/event mocks and no caller-side gates around the operations under test.
// RED names are source expectations, not observed results; execution belongs to the parent cloud job.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStreamEvent } from "@omega/core";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution } from "../run-execution.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { StudioRunCancelled } from "./cancel.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";
import { claimStudioContinuation, releaseStudioContinuation } from "./continue.js";
import { recoverInterruptedRun, recoverInterruptedRuns, registerLiveStudioServer } from "./interrupted-recovery.js";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
const unregister: Array<() => void> = [];
// These pin recovery without revision overlap (the legacy arm); overlap defaults on, so the variable is pinned off here.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0"); });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of unregister.splice(0)) stop();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-15T00:00:00.000Z";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ID = "callsite-run";
const workflow: AgentWorkflow = {
  id: "callsite-flow", name: "Call-site flow", entryNodeIds: ["input"], outputNodeId: "next",
  nodes: [{ id: "input", kind: "input" }, { id: "next", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-next", source: "input", target: "next" }]
};
const input = { input: "fixture" };
const checkpoint = (id = "c0", superstep = 0): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: AT,
  completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: ["input-next"], nextNodeIds: ["next"], state: {}
});
const runtime = (revision = 1, incarnation = "boot-1"): RuntimeIdentity => ({
  deploymentId: "callsite-deployment", revision, runtimeId: `runtime-${revision}`, incarnation
});
type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };
const owner = (): RevisionOwner => ({ pid: process.pid, server: "callsite-server", attempt: "callsite-attempt", runtime: runtime() });
const start = (id = ID): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: TRACE, executionId: id, createdAt: AT, startedAt: AT,
  workflow, input, steps: [], checkpoints: [checkpoint()]
});
const event = (kind: AgentWorkflowStreamEvent["kind"] = "workflow.started", cp?: AgentWorkflowCheckpoint): AgentWorkflowStreamEvent => ({
  kind, timestamp: AT, workflowId: workflow.id, workflowRunId: ID, traceId: TRACE,
  ...(cp === undefined ? {} : { checkpoint: cp, superstep: cp.superstep })
});
const result = (status: AgentWorkflowRunOutput["status"] = "succeeded"): AgentWorkflowRunOutput => ({
  id: ID, workflowId: workflow.id, traceId: TRACE, status, startedAt: AT, endedAt: AT,
  supersteps: 1, output: "fixture", steps: [], checkpoints: [checkpoint()]
});

async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-callsite-fencing-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(first);
  const second = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  stores.push(second);
  const who = owner();
  first.revisionOwnership.register(who.runtime, 300_000);
  expect(first.revisionOwnership.activate(who.runtime, 0, 1)).toBe(1);
  return { first, second, who };
}

// Gates below establish valid fixtures only; the actual recorder/continuation/recovery calls are unwrapped.
function seed(store: StudioDevStore, who: RevisionOwner, paused = false): void {
  store.revisionOwnership.withAdmission(who.runtime, 1, () => store.index.start(start(), who));
  if (paused) store.revisionOwnership.withAttempt(ID, who, () => {
    store.index.settle(ID, who, "paused", { steps: [], checkpoints: [checkpoint()], at: AT });
  });
}
function recorder(store: StudioDevStore, who: StudioRunOwner, saveCheckpoints = true): StudioRunRecorder {
  return new StudioRunRecorder(store.index, store.events, who, {
    kind: "continue", runId: ID, steps: [], checkpoints: [checkpoint()]
  }, saveCheckpoints);
}
function context(store: StudioDevStore) {
  return { fixture: { workflow }, runs: store.runs, index: store.runStore.index, events: store.runStore.events };
}
function expire(store: StudioDevStore, identity: RuntimeIdentity): void {
  // An already-expired persisted fixture, not a sleep or a caller-supplied production clock.
  store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(identity));
}
function snapshot(store: StudioDevStore) {
  return {
    row: store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = ?").get(ID),
    events: store.sqlite.prepare("SELECT * FROM studio_run_events WHERE run_id = ? ORDER BY seq").all(ID),
    notices: store.sqlite.prepare("SELECT * FROM studio_run_notices WHERE run_id = ? ORDER BY attempt").all(ID)
  };
}
function caught(write: () => unknown): unknown {
  try { write(); return undefined; } catch (error) { return error; }
}
async function rejected(write: Promise<unknown>): Promise<unknown> {
  try { await write; return undefined; } catch (error) { return error; }
}
/** True until the claim UPDATE is visible to a peer connection. */
function unclaimed(store: StudioDevStore): boolean {
  return store.index.get(ID)?.owner === undefined;
}
function expectOwnershipLost(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  // The existing index error and slice-2 gate error are both ownership refusals, not arbitrary failures.
  expect(error instanceof StudioRunOwnershipLost || (error instanceof Error && error.message === "Revision ownership lost")).toBe(true);
}

function replaceIncarnation(store: StudioDevStore, who: RevisionOwner): RevisionOwner {
  store.revisionOwnership.revoke(who.runtime, 1);
  const fresh = { ...who, runtime: { ...who.runtime, incarnation: "boot-2" } };
  store.revisionOwnership.register(fresh.runtime, 300_000);
  expect(store.revisionOwnership.activate(fresh.runtime, 1, 1)).toBe(2);
  store.revisionOwnership.withAdmission(fresh.runtime, 2, () => store.index.start(start(), fresh));
  return fresh;
}

describe("mandatory revision fences at the recorder call sites", () => {
  it("RED behavior: recorder event append refuses a revoked incarnation without changing the log", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const error = caught(() => recording.record(event("workflow.finished")));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder checkpoint refuses an expired lease without appending its event", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    expire(second, who.runtime);
    const before = snapshot(second);
    const error = caught(() => recording.record(event("workflow.checkpointed", checkpoint("c1", 1))));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder settle refuses a revoked lease without a terminal row or notice", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const error = caught(() => recording.settle(result()));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder first-event attach refuses an expired incarnation", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    expire(second, who.runtime);
    const before = snapshot(second);
    const error = caught(() => recording.record({ ...event(), workflowRunId: "late-execution" }));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder start refuses a revoked runtime before upserting the owned run", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = new StudioRunRecorder(first.index, first.events, who, { kind: "new", runId: ID, workflow, input });
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const error = caught(() => recording.record(event()));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder cannot leak an event before its superseded-incarnation checkpoint is refused", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    const fresh = replaceIncarnation(second, who);
    expect({ pid: fresh.pid, server: fresh.server, attempt: fresh.attempt }).toEqual({ pid: who.pid, server: who.server, attempt: who.attempt });
    const before = snapshot(second);
    const error = caught(() => recording.record(event("workflow.checkpointed", checkpoint("stale", 1))));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: exit-durability settle cannot fill unsaved events after lease expiry", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who, false);
    recording.record(event("workflow.checkpointed", checkpoint("exit", 1)));
    expect(second.events.list(ID)[0]!.event.checkpoint).toBeUndefined();
    expire(second, who.runtime);
    const before = snapshot(second);
    const error = caught(() => recording.settle({ ...result(), checkpoints: [checkpoint(), checkpoint("exit", 1)] }));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: recorder rolls back event append when its checkpoint write aborts", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    // A real SQLite write failure must roll back the preceding append, not leave half a checkpoint.
    first.sqlite.exec(`CREATE TEMP TRIGGER fail_checkpoint BEFORE UPDATE OF last_checkpoint_id ON studio_runs
      WHEN NEW.last_checkpoint_id = 'c1' BEGIN SELECT RAISE(ABORT, 'fixture checkpoint write failed'); END;`);
    const before = snapshot(second);
    const error = caught(() => recording.record(event("workflow.checkpointed", checkpoint("c1", 1))));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("fixture checkpoint write failed");
    expect(snapshot(second)).toEqual(before);
  });

  it("CONTROL: live exit-durability settlement fills its unsaved event and checkpoint", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who, false);
    recording.record(event("workflow.checkpointed", checkpoint("exit", 1)));
    expect(second.events.list(ID)[0]!.event.checkpoint).toBeUndefined();
    expect(recording.settle({ ...result(), checkpoints: [checkpoint(), checkpoint("exit", 1)] })).toBe("succeeded");
    expect(second.events.list(ID)[0]!.event.checkpoint).toMatchObject({ id: "exit" });
    expect(second.index.get(ID)).toMatchObject({ status: "succeeded", lastCheckpointId: "exit" });
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });

  it("CONTROL: a live owner starts, appends, checkpoints and settles through the recorder", async () => {
    const { first, second, who } = await pair();
    const recording = new StudioRunRecorder(first.index, first.events, who, { kind: "new", runId: ID, workflow, input });
    expect(recording.record(event()).seq).toBe(1);
    expect(recording.record(event("workflow.checkpointed", checkpoint())).seq).toBe(2);
    expect(second.index.get(ID)?.lastCheckpointId).toBe("c0");
    expect(recording.settle(result())).toBe("succeeded");
    expect(second.index.get(ID)?.status).toBe("succeeded");
    expect(second.events.count(ID)).toBe(2);
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });

  it("CONTROL: a DRAINING owner still appends, checkpoints and settles its existing attempt", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const recording = recorder(first, who);
    recording.record(event());
    const newer = runtime(2);
    second.revisionOwnership.register(newer, 300_000);
    expect(second.revisionOwnership.activate(newer, 1, 1)).toBe(2);
    expect(second.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(who.runtime))?.phase).toBe("draining");
    expect(recording.record(event("workflow.checkpointed", checkpoint("drained", 1))).seq).toBe(2);
    expect(second.index.get(ID)?.lastCheckpointId).toBe("drained");
    expect(recording.settle({ ...result(), checkpoints: [checkpoint(), checkpoint("drained", 1)] })).toBe("succeeded");
    expect(second.index.get(ID)?.status).toBe("succeeded");
    expect(second.events.count(ID)).toBe(2);
    expect(second.notices.forRun(ID)).toHaveLength(1);
    expect(JSON.parse(second.notices.forRun(ID)[0]!.body).run.revision).toBe(1);
  });

  it("CONTROL: a legacy recorder with no runtime identity keeps its existing write behavior", async () => {
    const { first, second, who } = await pair();
    const legacy: StudioRunOwner = { pid: who.pid, server: who.server, attempt: who.attempt };
    second.revisionOwnership.revoke(who.runtime, 1);
    const recording = new StudioRunRecorder(first.index, first.events, legacy, { kind: "new", runId: ID, workflow, input });
    recording.record(event());
    recording.record(event("workflow.checkpointed", checkpoint()));
    expect(second.index.get(ID)?.owner?.runtime).toBeUndefined();
    expect(recording.settle(result())).toBe("succeeded");
    expect(second.index.get(ID)?.status).toBe("succeeded");
    expect(second.events.count(ID)).toBe(2);
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });
});

describe("mandatory revision fences at the Continue call sites", () => {
  it("RED behavior: Continue claim refuses an expired runtime without taking the paused run", async () => {
    const { first, second, who } = await pair();
    seed(first, who, true);
    expire(second, who.runtime);
    const before = snapshot(second);
    const error = await rejected(claimStudioContinuation(context(first), ID, {}, who));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: Continue attach rechecks a lease revoked during its real core-store await", async () => {
    const { first, second, who } = await pair();
    seed(first, who, true);
    const pending = rejected(claimStudioContinuation(context(first), ID, { breakpoints: { before: ["next"] } }, who));
    // At the base, the first microtask completes importLegacyRun, takes index.claim, then awaits runs.get.
    // The real SQLite get has already read; this peer revokes before attach resumes. No timers or mocks.
    // The async run store seam (A7 slice a0) adds microtasks before index.claim; the claim and the start of the
    // core-store await still share one synchronous step, so yield one microtask at a time (inline: a helper's own
    // await would add ticks) and stop at the first tick at which the claim is visible, inside that await.
    for (let tick = 0; tick < 1_000 && unclaimed(second); tick += 1) await Promise.resolve();
    expect(second.index.get(ID)?.owner).toEqual(who);
    expect(second.index.get(ID)?.breakpoints).toBeUndefined();
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const error = await pending;
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: Continue error cleanup cannot release an incarnation revoked after claim", async () => {
    const { first, second, who } = await pair();
    seed(first, who, true);
    // A real, incompatible terminal core record makes claimCoreRecord refuse after index.claim.
    await first.runs.save({ workflow, input, run: result(), createdAt: AT });
    const coreBefore = await second.runs.get(ID);
    const pending = rejected(claimStudioContinuation(context(first), ID, {}, who));
    // The async run store seam (A7 slice a0) adds microtasks before index.claim; the claim and the start of the
    // core-store await still share one synchronous step, so yield one microtask at a time (inline: a helper's own
    // await would add ticks) and stop at the first tick at which the claim is visible, inside that await.
    for (let tick = 0; tick < 1_000 && unclaimed(second); tick += 1) await Promise.resolve();
    expect(second.index.get(ID)?.owner).toEqual(who);
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const error = await pending;
    expect(snapshot(second)).toEqual(before);
    expect(await second.runs.get(ID)).toEqual(coreBefore);
    expectOwnershipLost(error);
  });

  it("RED behavior: explicit Continue release refuses an expired incarnation", async () => {
    const { first, second, who } = await pair();
    seed(first, who, true);
    const continuation = await claimStudioContinuation(context(first), ID, {}, who);
    expect(continuation.coreClaimTaken).toBe(false);
    expire(second, who.runtime);
    const before = snapshot(second);
    const error = await rejected(releaseStudioContinuation(context(first), continuation));
    expect(snapshot(second)).toEqual(before);
    expectOwnershipLost(error);
  });

  it("RED behavior: paused-record adoption refuses a revoked caller before catch-up and index start", async () => {
    const { first, second, who } = await pair();
    await first.runs.save({
      workflow, input, createdAt: AT, streamEvents: [{ kind: "workflow.started", workflowRunId: ID }],
      run: { ...result("waiting"), output: { waiting: {
        kind: "breakpoint", checkpointId: "c0", before: ["next"], after: [], nextNodeIds: ["next"], reason: "Paused before next."
      } } }
    });
    expect(first.index.get(ID)).toBeUndefined();
    second.revisionOwnership.revoke(who.runtime, 1);
    const before = snapshot(second);
    const coreBefore = await second.runs.get(ID);
    const error = await rejected(claimStudioContinuation(context(first), ID, {}, who));
    expect(snapshot(second)).toEqual(before);
    expect(await second.runs.get(ID)).toEqual(coreBefore);
    expectOwnershipLost(error);
  });

  it("CONTROL: legacy Continue still claims and releases without a runtime identity", async () => {
    const { first, second, who } = await pair();
    const legacy: StudioRunOwner = { pid: who.pid, server: who.server, attempt: who.attempt };
    first.index.start({ ...start(), status: "paused" }, undefined);
    second.revisionOwnership.revoke(who.runtime, 1);
    const continuation = await claimStudioContinuation(context(first), ID, {}, legacy);
    expect(second.index.get(ID)?.owner).toEqual(legacy);
    await releaseStudioContinuation(context(first), continuation);
    expect(second.index.get(ID)).toMatchObject({ status: "paused", attempt: 1 });
    expect(second.index.get(ID)?.owner).toBeUndefined();
    expect(second.events.list(ID)).toEqual([]);
    expect(second.notices.forRun(ID)).toEqual([]);
  });

  it("CONTROL: a live Continue owner claims, attaches breakpoints and releases without executing", async () => {
    const { first, second, who } = await pair();
    seed(first, who, true);
    const continuation = await claimStudioContinuation(context(first), ID, { breakpoints: { before: ["next"] } }, who);
    expect(second.index.get(ID)).toMatchObject({ status: "running", owner: who, attempt: 2, breakpoints: { before: ["next"] } });
    await releaseStudioContinuation(context(first), continuation);
    expect(second.index.get(ID)).toMatchObject({ status: "paused", attempt: 1 });
    expect(second.index.get(ID)?.owner).toBeUndefined();
    expect(second.events.list(ID)).toEqual([]);
    expect(second.notices.forRun(ID)).toEqual([]);
  });
});

// endUnsettledAttempt is private, so enter its two branches through startStudioExecution.
// At this base execution constructs a legacy owner (run-execution.ts:119); it has no runtime input.
// Promote only the persisted fixture row in onRunId, then revoke. These are non-mutation CONTROLS
// for the existing token-only fallback, NOT evidence that execution propagates revision identity.
async function executionFailure(cancelled: boolean, revisionOwned: boolean) {
  const { first, second, who } = await pair();
  const registry = new StudioRunRegistry();
  let before: ReturnType<typeof snapshot> | undefined;
  const failure = new StudioRunOwnershipLost(ID);
  const execution = startStudioExecution({
    ...context(first), registry, server: who.server,
    fixture: {
      workflow,
      app: {
        async runWorkflow(_workflow, _input, options) {
          await options?.onEvent?.(event());
          throw failure;
        },
        async resumeWorkflow() { throw new Error("unexpected resume in new-run fixture"); }
      }
    }
  }, { kind: "run", request: { input: "fixture" } }, {
    onRunId(id) {
      expect(id).toBe(ID);
      if (revisionOwned) {
        first.sqlite.prepare("UPDATE studio_runs SET owner_runtime = ? WHERE id = ?").run(runtimeKey(who.runtime), id);
        expect(second.index.get(id)?.owner?.runtime).toEqual(who.runtime);
        second.revisionOwnership.revoke(who.runtime, 1);
      }
      if (cancelled) expect(registry.cancel(id, new StudioRunCancelled(id))).toBe(true);
      before = snapshot(second);
    }
  });
  await expect(execution.completed).rejects.toBe(failure);
  expect(before).toBeDefined();
  return { second, before };
}

describe("execution end paths and interrupted recovery", () => {
  it("CONTROL: execution cancelOwned cleanup cannot mutate a revoked revision-owned row", async () => {
    const { second, before } = await executionFailure(true, true);
    expect(snapshot(second)).toEqual(before);
    expect(second.index.get(ID)?.status).toBe("running");
    expect(await second.runs.get(ID)).toBeUndefined();
  });

  it("CONTROL: execution endGone cleanup cannot mutate a revoked revision-owned row", async () => {
    const { second, before } = await executionFailure(false, true);
    expect(snapshot(second)).toEqual(before);
    expect(second.index.get(ID)?.status).toBe("running");
    expect(await second.runs.get(ID)).toBeUndefined();
  });

  it("CONTROL: legacy execution cancellation still ends cancelled with one notice", async () => {
    const { second } = await executionFailure(true, false);
    expect(second.index.get(ID)?.status).toBe("cancelled");
    expect(second.index.get(ID)?.owner).toBeUndefined();
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });

  it("CONTROL: legacy execution failure still ends interrupted with one notice", async () => {
    const { second } = await executionFailure(false, false);
    expect(second.index.get(ID)?.status).toBe("interrupted");
    expect(second.index.get(ID)?.owner).toBeUndefined();
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });

  it("CONTROL: startup recovery preserves a live revision lease despite equal PID and an unknown local server", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    expect(who.pid).toBe(process.pid);
    // Deliberately not in the local live-server set: lease authority, not PID/server guesses, must win.
    const before = snapshot(second);
    expect(await recoverInterruptedRuns(first.runStore.index, () => AT)).toEqual([]);
    expect(snapshot(second)).toEqual(before);
  });

  it("CONTROL: recovery from a stale snapshot cannot end a fresh incarnation sharing PID, server and attempt", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    const stale = first.index.get(ID)!;
    const fresh = replaceIncarnation(second, who);
    expect(fresh.attempt).toBe(stale.owner?.attempt);
    expect(fresh.pid).toBe(stale.owner?.pid);
    expect(fresh.server).toBe(stale.owner?.server);
    const before = snapshot(second);
    expect(await recoverInterruptedRun(first.runStore.index, stale, () => AT)).toBe(false);
    expect(snapshot(second)).toEqual(before);
  });

  it("RED behavior: startup recovery revokes an expired incarnation before ending its attempt despite a live equal-PID server", async () => {
    const { first, second, who } = await pair();
    seed(first, who);
    unregister.push(registerLiveStudioServer(who.server));
    expire(second, who.runtime);
    expect(await recoverInterruptedRuns(first.runStore.index, () => AT)).toEqual([ID]);
    expect(second.sqlite.prepare("SELECT phase, sequence FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(who.runtime)))
      .toMatchObject({ phase: "revoked", sequence: 2 });
    expect(second.index.get(ID)).toMatchObject({ status: "interrupted", lastCheckpointId: "c0" });
    expect(second.index.get(ID)?.owner).toBeUndefined();
    expect(second.events.list(ID)).toEqual([]);
    expect(second.notices.forRun(ID)).toHaveLength(1);
    expect(await recoverInterruptedRuns(first.runStore.index, () => AT)).toEqual([]);
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });

  it("CONTROL: legacy startup recovery still interrupts an unknown local server", async () => {
    const { first, second, who } = await pair();
    first.index.start(start(), { pid: who.pid, server: who.server, attempt: who.attempt });
    expect(await recoverInterruptedRuns(first.runStore.index, () => AT)).toEqual([ID]);
    expect(second.index.get(ID)).toMatchObject({ status: "interrupted", lastCheckpointId: "c0" });
    expect(second.notices.forRun(ID)).toHaveLength(1);
  });
});
