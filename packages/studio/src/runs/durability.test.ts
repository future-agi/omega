// Studio's dev-store primitives in one process against a real SQLite file: the event log, the run index's
// atomic claim and owner fencing, and interrupted-run recovery. Deterministic; no model is involved.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { recoverInterruptedRuns, registerLiveStudioServer, studioRunOwnerGone } from "./interrupted-recovery.js";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "./run-index.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(location?: string): Promise<StudioDevStore> {
  const dir = location === undefined ? await mkdtemp(path.join(tmpdir(), "omega-studio-durability-")) : undefined;
  if (dir !== undefined) dirs.push(dir);
  const store = await StudioDevStore.open({ location: location ?? path.join(dir!, "studio.sqlite") });
  stores.push(store);
  return store;
}

const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const checkpoint = (id: string, superstep: number): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: "2026-10-13T00:00:00.000Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["next"], state: {}
});
const start = (id: string): StudioRunStart => ({
  id, workflowId: "flow", traceId: "trace", executionId: id, createdAt: "2026-10-13T00:00:00.000Z",
  startedAt: "2026-10-13T00:00:00.000Z", workflow, input: { input: "hi" }, steps: [], checkpoints: []
});
const owner = (attempt: string, pid = process.pid, server = "live-server"): StudioRunOwner => ({ pid, server, attempt });

/** The pid of a process that has exited, so no process holds it right now. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("close", resolve));
  return child.pid!;
}

describe("Studio event log", () => {
  it("appends contiguous seqs per run for its owner only, and catches up from a longer stored record only", async () => {
    const { events, index } = await open();
    index.start(start("a"), owner("a1"));
    index.start(start("b"), owner("b1"));
    const seqs = [events.append("a", "a1", { kind: "one" }), events.append("a", "a1", { kind: "two" }), events.append("b", "b1", { kind: "other" })];
    expect(seqs).toEqual([1, 2, 1]);
    expect(() => events.append("a", "b1", { kind: "intruder" })).toThrow(StudioRunOwnershipLost);
    expect(() => events.append("missing", "a1", { kind: "orphan" })).toThrow(StudioRunOwnershipLost);
    expect(events.list("a", 1)).toEqual([{ seq: 2, event: { kind: "two" } }]);
    expect(events.catchUp("a", [{ kind: "one" }])).toBe(2);
    expect(events.catchUp("a", [{ kind: "one" }, { kind: "two" }, { kind: "three" }])).toBe(3);
    expect(events.list("a").map((item) => [item.seq, item.event.kind])).toEqual([[1, "one"], [2, "two"], [3, "three"]]);
  });

  it("keeps what was appended across a reopen of the same file", async () => {
    const first = await open();
    first.index.start(start("run"), owner("a1"));
    first.events.append("run", "a1", { kind: "workflow.started" });
    const location = first.location;
    first.close();
    const second = await open(location);
    expect(second.events.list("run")).toEqual([{ seq: 1, event: { kind: "workflow.started" } }]);
    expect(second.index.get("run")).toMatchObject({ status: "running", owner: { attempt: "a1" } });
  });
});

describe("Studio run index", () => {
  it("lets exactly one of two claims take an interrupted run, and only at the checkpoint the caller read", async () => {
    const { index, runStore } = await open();
    const unregister = registerLiveStudioServer("live-server");
    try {
      index.start(start("run"), owner("a1", await deadPid(), "gone"));
      index.checkpoint("run", owner("a1"), { steps: [], checkpoints: [checkpoint("cp-1", 0)], at: "2026-10-13T00:00:01.000Z" });
      expect(await recoverInterruptedRuns(runStore.index)).toEqual(["run"]);
      const claim = { from: ["interrupted", "paused"] as const, at: "2026-10-13T00:00:02.000Z" };
      expect(index.claim("run", owner("b1"), { ...claim, lastCheckpointId: "cp-0" })).toBe(false);
      expect(index.claim("run", owner("b1"), { ...claim, lastCheckpointId: "cp-1" })).toBe(true);
      expect(index.claim("run", owner("b2"), { ...claim, lastCheckpointId: "cp-1" })).toBe(false);
      expect(index.get("run")).toMatchObject({ status: "running", owner: { attempt: "b1" }, attempt: 2, lastCheckpointId: "cp-1" });
    } finally { unregister(); }
  });

  it("fences every owner write: a superseded attempt cannot write a checkpoint or settle", async () => {
    const { index } = await open();
    index.start(start("run"), owner("a1"));
    index.checkpoint("run", owner("a1"), { steps: [], checkpoints: [checkpoint("cp-1", 0)], at: "2026-10-13T00:00:01.000Z" });
    expect(index.interrupt("run", "a1", "2026-10-13T00:00:02.000Z")).toBe(true);
    const progress = { steps: [], checkpoints: [checkpoint("cp-2", 1)], at: "2026-10-13T00:00:03.000Z" };
    expect(() => index.checkpoint("run", owner("a1"), progress)).toThrow(StudioRunOwnershipLost);
    expect(() => index.settle("run", owner("a1"), "succeeded", progress)).toThrow(StudioRunOwnershipLost);
    expect(index.get("run")).toMatchObject({ status: "interrupted", lastCheckpointId: "cp-1" });
  });
});

describe("interrupted-run recovery", () => {
  it("marks only runs whose owner is gone: a dead pid or a closed server in this process, never a live one", async () => {
    const { index, runStore } = await open();
    const unregister = registerLiveStudioServer("live-server");
    try {
      const dead = await deadPid();
      expect(studioRunOwnerGone({ pid: dead, server: "x" })).toBe(true);
      expect(studioRunOwnerGone({ pid: process.pid, server: "live-server" })).toBe(false);
      expect(studioRunOwnerGone({ pid: process.pid, server: "closed-server" })).toBe(true);
      index.start(start("dead-pid"), owner("a", dead, "elsewhere"));
      index.start(start("closed-server"), owner("b", process.pid, "closed-server"));
      index.start(start("live"), owner("c"));
      expect((await recoverInterruptedRuns(runStore.index)).sort()).toEqual(["closed-server", "dead-pid"]);
      expect(index.get("live")).toMatchObject({ status: "running" });
      expect(index.get("dead-pid")).toMatchObject({ status: "interrupted", interruptedAt: expect.any(String) });
      expect(index.get("dead-pid")?.owner).toBeUndefined();
      expect(await recoverInterruptedRuns(runStore.index)).toEqual([]);
    } finally { unregister(); }
  });
});
