// Real execution entry point and two real connections; no store/index/event mocks or timers.
// RED/CONTROL labels describe source predictions at the tests-only commit, not executed proof.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  workflowRunClaimId, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEventHandler
} from "@omega/core";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution, type StudioExecutionRequest } from "../run-execution.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { StudioRunCancelled } from "./cancel.js";
import { recoverInterruptedRuns } from "./interrupted-recovery.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
const releases: Array<() => void> = [];
const completions: Promise<unknown>[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(completions.splice(0));
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-15T00:00:00.000Z";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ID = "finalization-run";
const EXECUTION = "runner-execution";
const workflow: AgentWorkflow = {
  id: "finalization-flow", name: "Finalization flow", entryNodeIds: ["input"], outputNodeId: "next",
  nodes: [{ id: "input", kind: "input" }, { id: "next", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-next", source: "input", target: "next" }]
};
const input = { input: "fixture" };
const checkpoint = (id = "done", phase: AgentWorkflowCheckpoint["phase"] = "after_superstep"): AgentWorkflowCheckpoint => ({
  id, phase, superstep: id === "waiting" ? 0 : 1, createdAt: AT,
  completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: ["input-next"], nextNodeIds: ["next"], state: {}
});
const runtime: RuntimeIdentity = { deploymentId: "finalization-deployment", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const result = (id = EXECUTION): AgentWorkflowRunOutput => ({
  id, workflowId: workflow.id, traceId: TRACE, status: "succeeded", startedAt: AT, endedAt: AT,
  supersteps: 2, output: "finished", steps: [], checkpoints: [checkpoint()]
});
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function snapshot(store: StudioDevStore, id: string) {
  return {
    row: store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = ?").get(id),
    core: store.sqlite.prepare("SELECT * FROM omega_workflow_runs WHERE id = ?").get(id),
    events: store.events.list(id), notices: store.notices.forRun(id)
  };
}
type Kind = "run" | "queued" | "fork" | "resume";
async function pausedExecution(kind: Kind = "run", failure?: Error, legacy = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-execution-finalization-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(first);
  const second = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  stores.push(second);
  first.revisionOwnership.register(runtime, 300_000);
  expect(first.revisionOwnership.activate(runtime, 0, 1)).toBe(1);
  const id = kind === "queued" || kind === "resume" ? ID : EXECUTION;
  const waiting = checkpoint("waiting", "waiting");
  if (kind === "queued") {
    first.index.queue({ id, workflowId: workflow.id, workflow, input, createdAt: AT });
    // As runs/schedule.ts queues under a runtime: the policy names the queuing runtime that may take the run over.
    if (!legacy) first.policies.set({ runId: id, createdAt: AT, queuedBy: { pid: process.pid, server: "finalization-server", runtime } });
  }
  if (kind === "resume") await first.runs.save({
    workflow, input, createdAt: AT, run: { ...result(id), status: "waiting", output: null, checkpoints: [waiting] }
  });
  const reached = barrier(), proceed = barrier();
  releases.push(proceed.release);
  const registry = new StudioRunRegistry();
  const perform = async (onEvent: AgentWorkflowStreamEventHandler | undefined) => {
    for (const event of [
      { kind: "workflow.started" as const },
      { kind: "workflow.checkpointed" as const, checkpoint: checkpoint(), superstep: 1 },
      ...(failure === undefined ? [{ kind: "workflow.finished" as const }] : [])
    ]) await onEvent?.({ ...event, timestamp: AT, workflowId: workflow.id, workflowRunId: EXECUTION, traceId: TRACE });
    reached.release();
    await proceed.promise;
    if (failure !== undefined) throw failure;
    return result();
  };
  const request: StudioExecutionRequest = kind === "resume"
    ? { kind: "resume", runId: id, request: { checkpointId: waiting.id } }
    : kind === "fork"
      ? { kind: "fork", input, from: { checkpoint: waiting, previousSteps: [], previousCheckpoints: [waiting] } }
      : { kind: "run", request: input };
  const execution = startStudioExecution({
    fixture: {
      workflow,
      app: {
        async runWorkflow(_workflow, _input, options) { return perform(options?.onEvent); },
        async resumeWorkflow(_workflow, _input, options) { return perform(options.onEvent); }
      }
    },
    runs: first.runs, index: first.runStore.index, events: first.runStore.events, registry, server: "finalization-server",
    ...(legacy ? {} : { runtime })
  }, request, kind === "queued" ? { queued: { runId: id, createdAt: AT } } : {});
  completions.push(execution.completed);
  void execution.completed.catch(() => undefined);
  await Promise.race([reached.promise, execution.completed.then(() => { throw new Error("Execution missed its barrier"); })]);
  expect((await execution.started).id).toBe(id);
  expect(second.index.get(id)?.status).toBe("running");
  expect(second.index.get(id)?.owner?.runtime).toEqual(legacy ? undefined : runtime);
  return { first, second, registry, execution, id, finish: proceed.release };
}
function drain(store: StudioDevStore) {
  const next = { ...runtime, revision: 2, runtimeId: "runtime-2", incarnation: "boot-2" };
  store.revisionOwnership.register(next, 300_000);
  expect(store.revisionOwnership.activate(next, 1, 1)).toBe(2);
  expect(store.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(runtime))?.phase).toBe("draining");
}
async function expectEnded(store: StudioDevStore, id: string, status: string) {
  expect(store.index.get(id)?.status).toBe(status);
  expect(store.index.get(id)?.owner).toBeUndefined();
  expect(store.notices.forRun(id)).toHaveLength(1);
  expect(JSON.parse(store.notices.forRun(id)[0]!.body).run).toMatchObject({ status, revision: 1 });
  expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([]);
  expect(store.notices.forRun(id)).toHaveLength(1);
}

describe("runtime-bound execution finalization", () => {
  it("RED: a worker exit ends its live runtime attempt interrupted with one notice", async () => {
    const failure = new StudioWorkerExited(process.pid, 1, null, "exit");
    const { second, execution, id, finish } = await pausedExecution("run", failure);
    finish();
    await expect(execution.completed).rejects.toBe(failure);
    await expectEnded(second, id, "interrupted");
    expect(await second.runs.get(id)).toBeUndefined();
  });

  it("RED: a thrown cancellation ends its live runtime attempt cancelled with one notice", async () => {
    const failure = new StudioRunCancelled(EXECUTION);
    const { second, registry, execution, id, finish } = await pausedExecution("run", failure);
    expect(registry.cancel(id, failure)).toBe(true);
    finish();
    await expect(execution.completed).rejects.toBe(failure);
    await expectEnded(second, id, "cancelled");
  });

  it("RED: a core persistence failure ends its live runtime attempt interrupted with one notice", async () => {
    const { second, execution, id, finish } = await pausedExecution();
    second.sqlite.exec(`CREATE TRIGGER fail_core BEFORE INSERT ON omega_workflow_runs
      BEGIN SELECT RAISE(ABORT, 'fixture core save failed'); END;`);
    finish();
    await expect(execution.completed).rejects.toThrow("fixture core save failed");
    await expectEnded(second, id, "interrupted");
    expect(await second.runs.get(id)).toBeUndefined();
  });

  it("RED: an exceptional draining attempt can still end with its own revision notice", async () => {
    const failure = new Error("fixture runner failed");
    const { second, execution, id, finish } = await pausedExecution("run", failure);
    drain(second);
    finish();
    await expect(execution.completed).rejects.toBe(failure);
    await expectEnded(second, id, "interrupted");
  });

  it("RED: cleanup preserves a core outcome already committed before a save error", async () => {
    const { second, execution, id, finish } = await pausedExecution();
    // Seed the durable side of an unknown save outcome, then fail the execution's next save.
    const saved = await second.runs.save({ workflow, input, run: result(id), createdAt: AT });
    expect(saved.status).toBe("succeeded");
    second.sqlite.exec(`CREATE TRIGGER fail_final_save BEFORE INSERT ON omega_workflow_runs
      BEGIN SELECT RAISE(ABORT, 'fixture final save failed'); END;`);
    finish();
    await expect(execution.completed).rejects.toThrow("fixture final save failed");
    await expectEnded(second, id, "succeeded");
    expect(await second.runs.get(id)).toEqual(saved);
  });

  it("CONTROL: legacy execution failure still ends interrupted with one notice", async () => {
    const failure = new Error("fixture legacy failure");
    const { second, execution, id, finish } = await pausedExecution("run", failure, true);
    finish();
    await expect(execution.completed).rejects.toBe(failure);
    await expectEnded(second, id, "interrupted");
  });

  it("CONTROL: a failed terminal notice rolls back runtime finalization", async () => {
    const failure = new Error("fixture runner failed");
    const { first, second, execution, id, finish } = await pausedExecution("run", failure);
    first.sqlite.exec(`CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON studio_run_notices
      BEGIN SELECT RAISE(ABORT, 'fixture notice failed'); END;`);
    const before = snapshot(second, id);
    finish();
    await expect(execution.completed).rejects.toBe(failure);
    expect(snapshot(second, id)).toEqual(before);
  });

  it.each(["run", "queued", "fork", "resume"] as const)("RED: revoked %s completion cannot change the core record", async (kind) => {
    const { second, execution, id, finish } = await pausedExecution(kind);
    const before = snapshot(second, id);
    if (kind === "resume") expect(workflowRunClaimId(await second.runs.get(id))).toBeDefined();
    second.revisionOwnership.revoke(runtime, 1);
    finish();
    await expect(execution.completed).rejects.toThrow("Revision ownership lost");
    expect(snapshot(second, id)).toEqual(before);
  });

  it("RED: an attempt replaced before completion cannot change core or the replacement row", async () => {
    const { second, execution, id, finish } = await pausedExecution();
    second.sqlite.prepare("UPDATE studio_runs SET owner_attempt = ? WHERE id = ?").run("replacement-attempt", id);
    const before = snapshot(second, id);
    finish();
    await expect(execution.completed).rejects.toThrow("Revision ownership lost");
    expect(snapshot(second, id)).toEqual(before);
  });

  it.each(["run", "queued", "fork", "resume"] as const)("CONTROL: draining %s completion still saves and settles", async (kind) => {
    const { second, execution, id, finish } = await pausedExecution(kind);
    drain(second);
    finish();
    await expect(execution.completed).resolves.toMatchObject({ id, status: "succeeded" });
    expect(await second.runs.get(id)).toMatchObject({ id, status: "succeeded" });
    expect(workflowRunClaimId(await second.runs.get(id))).toBeUndefined();
    await expectEnded(second, id, "succeeded");
  });

  it("CONTROL: resume completion still refuses a replaced core claim while its runtime is live", async () => {
    const { second, execution, id, finish } = await pausedExecution("resume");
    await second.runs.saveIf!(id, (record) => {
      if (record === undefined) throw new Error("Missing claimed fixture");
      return { workflow, input, run: record.run, createdAt: record.createdAt, metadata: { workflowRunClaim: { claimId: "replacement-claim" } } };
    });
    const before = await second.runs.get(id);
    finish();
    await expect(execution.completed).rejects.toThrow("is no longer claimed");
    expect(await second.runs.get(id)).toEqual(before);
  });
});
