import { describe, expect, it, vi } from "vitest";
import type { DurableRunRecord, DurableRunStore, JsonValue } from "@omega/core";
import {
  backgroundTaskFromArtifact, backgroundTaskFromRecord, backgroundTaskToRecord,
  type ChatBackgroundArtifact, type ChatBackgroundTask, type ChatBackgroundWorktreeArtifact,
} from "./background-tasks.js";
import { backgroundMergeWorkspaceNote, taskTreeLaneBaseFor } from "./background-worktree-base.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  persistBackgroundArtifacts, persistBackgroundTaskRecords, restoreBackgroundArtifacts, restoreBackgroundTaskRecords, restoreRealtimeAttachment,
  type ChatSessionBackgroundTaskRecord,
} from "./session-controls.js";

vi.mock("./git-exec.js", () => ({
  execGit: async (args: readonly string[]) => args.includes("--show-toplevel") ? "/repo\n" : "sub/\n",
}));

const origin = (id: string, dependsOn: readonly string[]) => originForTaskPlanNode("write and check", {
  id, title: id, objective: id, role: "coder", lane: "coder", dependsOn, successCriteria: ["ok"], expectedEvidence: ["diff"],
});
const check = origin("check", ["draft"]);
const worktree: ChatBackgroundWorktreeArtifact = {
  path: "/gone", branch: "b", baseRef: "abc", createdAt: "x", status: "?? outside.md",
};
const taskRecord = (): ChatSessionBackgroundTaskRecord => ({
  id: "bg-1", target: "coder", task: "draft", status: "done", startedAt: "x", carriedTurns: 0, origin: origin("draft", []),
});
const task = (): ChatBackgroundTask => ({ ...taskRecord(), promise: Promise.resolve() });
const artifact = (): ChatBackgroundArtifact => ({
  id: "a", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0,
  origin: origin("draft", []), executionStatus: "done",
});
async function withInherited<T>(key: string, value: unknown, run: () => T | Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, previous);
  }
}
const decide = (value: ChatBackgroundTask, exists = false) => taskTreeLaneBaseFor(check, [value], () => exists);
const note = (value: ChatBackgroundTask) => backgroundMergeWorkspaceNote("/repo/sub", value);

function durableRecord(artifacts = [artifact()], tasks = [taskRecord()]): DurableRunRecord {
  return {
    id: "record", agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" },
    input: { input: "" }, status: "running", sessionId: "session", traceId: "trace", createdAt: "x", updatedAt: "x", checkpoints: [],
    metadata: { backgroundArtifacts: artifacts as unknown as JsonValue, backgroundTasks: tasks as unknown as JsonValue },
  };
}
async function persist(artifacts = [artifact()], tasks = [taskRecord()]): Promise<DurableRunRecord> {
  let saved = durableRecord([], []);
  const store = { update: async (_id: string, update: Partial<DurableRunRecord>) => {
    saved = { ...saved, metadata: { ...saved.metadata, ...update.metadata } };
  } } as unknown as DurableRunStore;
  await persistBackgroundArtifacts(store, "record", artifacts);
  await persistBackgroundTaskRecords(store, "record", tasks);
  return saved;
}

// Each absent-container case is red at b75087d644: guarded leaves alone accept an inherited container's own fields.
describe("NO-PROTO-6 round 2: declared worktree containers", () => {
  it.each(["task.worktree", "task.artifact.worktree", "task.artifact"] as const)("ignores inherited %s in dependency and merge decisions", async (site) => {
    const value = site === "task.artifact.worktree" ? { ...task(), artifact: artifact() } : task();
    const field = site === "task.artifact" ? "artifact" : "worktree";
    const injected = field === "artifact" ? { ...artifact(), worktree } : worktree;
    const clean = { missing: decide(value), present: decide(value, true), note: await note(value) };
    expect(clean).toEqual({ missing: { kind: "head" }, present: { kind: "head" }, note: undefined });
    const polluted = await withInherited(field, injected, async () => ({
      missing: decide(value), present: decide(value, true), note: await note(value),
    }));
    expect(polluted).toEqual(clean);
  });

  it.each(["task", "artifact"] as const)("retains own and caller-base worktrees on the %s", async (source) => {
    for (const declared of [{ worktree }, Object.create({ worktree })]) {
      const value = source === "task"
        ? Object.assign(declared, task()) as ChatBackgroundTask
        : { ...task(), artifact: Object.assign(declared, artifact()) as ChatBackgroundArtifact };
      const clean = { decision: decide(value), note: await note(value) };
      expect(clean.decision).toEqual({ kind: "refused", reason: "dependency_worktree_missing:bg-1" });
      expect(clean.note?.outside).toEqual(["outside.md"]);
      expect(await withInherited("worktree", { ...worktree, status: "?? invented.md" }, async () => ({
        decision: decide(value), note: await note(value),
      }))).toEqual(clean);
    }
  });

  it("preserves a declared artifact base and captures its container getter once", async () => {
    let reads = 0;
    const value = Object.assign(Object.create({ get artifact() { reads += 1; return { ...artifact(), worktree }; } }), task()) as ChatBackgroundTask;
    const decision = await withInherited("artifact", { ...artifact(), worktree: { ...worktree, status: "" } }, () => decide(value));
    expect(decision).toEqual({ kind: "refused", reason: "dependency_worktree_missing:bg-1" });
    expect(reads).toBe(1);
    reads = 0;
    expect((await note(value))?.outside).toEqual(["outside.md"]);
    expect(reads).toBe(1);
  });

  it.each([null, 42, "worktree", [], () => undefined])("rejects malformed containers (%s)", async (container) => {
    const value = { ...task(), worktree: container, artifact: { ...artifact(), worktree: container } } as unknown as ChatBackgroundTask;
    expect(decide(value)).toEqual({ kind: "head" });
    expect(await note(value)).toBeUndefined();
    expect(await note({ ...task(), artifact: container } as unknown as ChatBackgroundTask)).toBeUndefined();
  });

  it("never promotes inherited containers in task/artifact record adapters", async () => {
    const converted = await withInherited("worktree", worktree, () => [
      backgroundTaskFromArtifact(artifact()), backgroundTaskFromRecord(taskRecord()), backgroundTaskToRecord(task()),
    ]);
    for (const value of converted) expect(Object.hasOwn(value, "worktree")).toBe(false);
    const convertedArtifact = await withInherited("artifact", { ...artifact(), worktree }, () => backgroundTaskToRecord(task()));
    expect(Object.hasOwn(convertedArtifact, "artifactId")).toBe(false);
    for (const value of [
      backgroundTaskFromArtifact({ ...artifact(), worktree }),
      backgroundTaskFromRecord({ ...taskRecord(), worktree }),
      backgroundTaskToRecord({ ...task(), worktree }),
    ]) expect(value.worktree).toBe(worktree);
  });

  it("does not persist an inherited worktree through JSON, restoration, or the final lane decision", async () => {
    const saved = await withInherited("worktree", worktree, () => persist());
    // Remove pollution BEFORE JSON and restoration: a copied own container would survive all subsequent guards.
    const restored = JSON.parse(JSON.stringify(saved)) as DurableRunRecord;
    const restoredArtifacts = restoreBackgroundArtifacts(restored);
    const restoredTasks = restoreBackgroundTaskRecords(restored);
    expect(restoredArtifacts).toHaveLength(1);
    expect(restoredTasks).toHaveLength(1);
    expect(Object.hasOwn(restoredArtifacts[0]!, "worktree")).toBe(false);
    expect(Object.hasOwn(restoredTasks[0]!, "worktree")).toBe(false);
    const value = backgroundTaskFromRecord(restoredTasks[0]!, restoredArtifacts[0]!);
    expect(decide(value)).toEqual({ kind: "head" });
    expect(await note(value)).toBeUndefined();
  });

  it("guards restoration independently of normalization", async () => {
    const restored = await withInherited("worktree", worktree, () => ({
      artifacts: restoreBackgroundArtifacts(durableRecord()), tasks: restoreBackgroundTaskRecords(durableRecord()),
    }));
    expect(restored.artifacts).toHaveLength(1);
    expect(restored.tasks).toHaveLength(1);
    for (const value of [...restored.artifacts, ...restored.tasks]) expect(Object.hasOwn(value, "worktree")).toBe(false);
    expect(decide(backgroundTaskFromRecord(restored.tasks[0]!, restored.artifacts[0]!))).toEqual({ kind: "head" });
  });

  it("keeps unrelated realtime parsing outside the worktree-only guard change", async () => {
    const input = durableRecord();
    const attachment = { sessionId: "fixture", serverUrl: "https://example.invalid", attachedAt: "x", source: "operator" };
    const value = { ...input, metadata: { ...input.metadata, realtimeAttachment: attachment } };
    const restored = await withInherited("serverApiKeyEnv", "FIXTURE_KEY_NAME", () => restoreRealtimeAttachment(value));
    expect(restored).toEqual({ ...attachment, serverApiKeyEnv: "FIXTURE_KEY_NAME" });
    expect(Object.hasOwn(restored!, "serverApiKeyEnv")).toBe(true);
  });

  it("round-trips legitimate own/base worktrees through normalization and restoration", async () => {
    for (const base of [false, true]) {
      const a = base ? Object.assign(Object.create({ worktree }), artifact()) as ChatBackgroundArtifact : { ...artifact(), worktree };
      const t = base ? Object.assign(Object.create({ worktree }), taskRecord()) as ChatSessionBackgroundTaskRecord : { ...taskRecord(), worktree };
      const saved = await withInherited("worktree", { ...worktree, status: "?? invented.md" }, () => persist([a], [t]));
      const restored = JSON.parse(JSON.stringify(saved)) as DurableRunRecord;
      expect(restoreBackgroundArtifacts(restored)[0]!.worktree).toEqual(worktree);
      expect(restoreBackgroundTaskRecords(restored)[0]!.worktree).toEqual(worktree);
      const value = backgroundTaskFromRecord(restoreBackgroundTaskRecords(restored)[0]!, restoreBackgroundArtifacts(restored)[0]!);
      expect(decide(value)).toEqual({ kind: "refused", reason: "dependency_worktree_missing:bg-1" });
      expect((await note(value))?.outside).toEqual(["outside.md"]);
    }
  });
});
