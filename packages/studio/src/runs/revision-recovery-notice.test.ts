// A run recovered by another revision's store keeps the revision that produced it in its terminal notice.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunStart } from "./run-index.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
// These pin recovery without revision overlap (the legacy arm); overlap defaults on, so the variable is pinned off here.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0"); });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-15T00:00:00.000Z";
const ID = "recovery-notice-run";
const workflow: AgentWorkflow = {
  id: "recovery-notice-flow", name: "Recovery notice flow", entryNodeIds: ["input"], outputNodeId: "next",
  nodes: [{ id: "input", kind: "input" }, { id: "next", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-next", source: "input", target: "next" }]
};
const checkpoint: AgentWorkflowCheckpoint = {
  id: "c0", phase: "after_superstep", superstep: 0, createdAt: AT,
  completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: ["input-next"], nextNodeIds: ["next"], state: {}
};
const start: StudioRunStart = {
  id: ID, workflowId: workflow.id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: ID, createdAt: AT, startedAt: AT,
  workflow, input: { input: "fixture" }, steps: [], checkpoints: [checkpoint]
};
const runtime = (revision: number): RuntimeIdentity => ({
  deploymentId: "recovery-notice-deployment", revision, runtimeId: `runtime-${revision}`, incarnation: "boot-1"
});

async function stores2() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-recovery-notice-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const one = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(one);
  const two = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  stores.push(two);
  return { one, two };
}
function revisions(store: StudioDevStore): unknown[] {
  return store.notices.forRun(ID).map((notice) => (JSON.parse(notice.body) as { run: { revision: unknown } }).run.revision);
}

describe("terminal notices for runs recovered across revisions", () => {
  it("labels a revision 1 attempt recovered by revision 2's store with revision 1", async () => {
    const { one, two } = await stores2();
    const owner = { pid: process.pid, server: "recovery-notice-server", attempt: "attempt-1", runtime: runtime(1) };
    one.revisionOwnership.register(owner.runtime, 300_000);
    expect(one.revisionOwnership.activate(owner.runtime, 0, 1)).toBe(1);
    one.revisionOwnership.withAdmission(owner.runtime, 1, () => one.index.start(start, owner));
    two.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(owner.runtime));
    expect(two.index.endExpiredRevision(ID, owner, AT)).toBe("interrupted");
    expect(revisions(one)).toEqual([1]);
  });

  it("CONTROL: a revision 2 attempt recovered by revision 2's own store keeps revision 2", async () => {
    const { one, two } = await stores2();
    const owner = { pid: process.pid, server: "recovery-notice-server", attempt: "attempt-2", runtime: runtime(2) };
    two.revisionOwnership.register(owner.runtime, 300_000);
    expect(two.revisionOwnership.activate(owner.runtime, 0, 1)).toBe(1);
    two.revisionOwnership.withAdmission(owner.runtime, 1, () => two.index.start(start, owner));
    one.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(owner.runtime));
    expect(two.index.endExpiredRevision(ID, owner, AT)).toBe("interrupted");
    expect(revisions(one)).toEqual([2]);
  });
});
