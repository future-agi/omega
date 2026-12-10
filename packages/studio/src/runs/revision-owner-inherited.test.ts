// An owner object that only inherits a runtime identity must not act as that revision's owner, nor
// reach revision-owned rows through the legacy (identity-free) path.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-15T00:00:00.000Z";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ID = "inherited-run";
const workflow: AgentWorkflow = {
  id: "inherited-flow", name: "Inherited flow", entryNodeIds: ["input"], outputNodeId: "next",
  nodes: [{ id: "input", kind: "input" }, { id: "next", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-next", source: "input", target: "next" }]
};
const checkpoint = (id = "c0", superstep = 0): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: AT,
  completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: ["input-next"], nextNodeIds: ["next"], state: {}
});
const runtime: RuntimeIdentity = { deploymentId: "inherited-deployment", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const who = { pid: process.pid, server: "inherited-server", attempt: "inherited-attempt", runtime };
const start: StudioRunStart = {
  id: ID, workflowId: workflow.id, traceId: TRACE, executionId: ID, createdAt: AT, startedAt: AT,
  workflow, input: { input: "fixture" }, steps: [], checkpoints: [checkpoint()]
};
const checkpointed: AgentWorkflowStreamEvent = {
  kind: "workflow.checkpointed", timestamp: AT, workflowId: workflow.id, workflowRunId: ID, traceId: TRACE,
  checkpoint: checkpoint("c1", 1), superstep: 1
};

function inheriting(): StudioRunOwner {
  // Own pid/server/attempt; the runtime identity is only on the prototype.
  return Object.assign(Object.create({ runtime }) as object, { pid: who.pid, server: who.server, attempt: who.attempt }) as StudioRunOwner;
}

async function revoked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-inherited-owner-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location });
  stores.push(first);
  const second = await StudioDevStore.open({ location });
  stores.push(second);
  first.revisionOwnership.register(runtime, 300_000);
  expect(first.revisionOwnership.activate(runtime, 0, 1)).toBe(1);
  first.revisionOwnership.withAdmission(runtime, 1, () => first.index.start(start, who));
  second.revisionOwnership.revoke(runtime, 1);
  return { first, second };
}
const row = (store: StudioDevStore) => store.sqlite.prepare("SELECT * FROM studio_runs WHERE id = ?").get(ID);
const notices = (store: StudioDevStore) => store.sqlite.prepare("SELECT * FROM studio_run_notices WHERE run_id = ?").all(ID);

describe("owners that only inherit a runtime identity", () => {
  it("cannot checkpoint a revoked revision-owned run through the recorder", async () => {
    const { first, second } = await revoked();
    const before = row(second);
    const recording = new StudioRunRecorder(first.index, first.events, inheriting(), {
      kind: "continue", runId: ID, steps: [], checkpoints: [checkpoint()]
    });
    expect(() => recording.record(checkpointed)).toThrow(StudioRunOwnershipLost);
    expect(row(second)).toEqual(before);
    expect(notices(second)).toEqual([]);
  });

  it("cannot settle a revoked revision-owned run through the index", async () => {
    const { first, second } = await revoked();
    const before = row(second);
    expect(() => first.index.settle(ID, inheriting(), "succeeded", { steps: [], checkpoints: [checkpoint()], at: AT }))
      .toThrow(StudioRunOwnershipLost);
    expect(row(second)).toEqual(before);
    expect(notices(second)).toEqual([]);
  });

  it("are refused by the attempt gate as having no revision identity", async () => {
    const { first } = await revoked();
    let called = false;
    expect(() => first.revisionOwnership.withAttempt(ID, inheriting(), () => { called = true; })).toThrow("Revision identity required");
    expect(called).toBe(false);
  });

  it("CONTROL: the same owner with its own runtime is refused for the revoked lease, not for missing identity", async () => {
    const { first } = await revoked();
    expect(() => first.revisionOwnership.withAttempt(ID, who, () => undefined)).toThrow("Revision ownership lost");
  });
});
