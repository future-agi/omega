import { describe, expect, it, vi } from "vitest";
import type { DurableRunRecord, DurableRunStore, JsonValue } from "@omega/core";
import type { ChatBackgroundTask, ChatBackgroundWorktreeArtifact } from "./background-tasks.js";
import { backgroundMergeWorkspaceNote, taskTreeLaneBaseFor } from "./background-worktree-base.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  persistBackgroundArtifacts, persistBackgroundTaskRecords, restoreBackgroundArtifacts, restoreBackgroundTaskRecords,
  type ChatSessionBackgroundArtifact, type ChatSessionBackgroundTaskRecord,
} from "./session-controls.js";

// The workspace-note tests exercise its real parser, with only git's repository lookup stubbed.
vi.mock("./git-exec.js", () => ({
  execGit: async (args: readonly string[]) => args.includes("--show-toplevel") ? "/repo\n" : "sub/\n",
}));

const worktree = (): ChatBackgroundWorktreeArtifact => ({ path: "/gone", branch: "b", baseRef: "abc", createdAt: "x" });
const origin = (id: string, dependsOn: readonly string[]) => originForTaskPlanNode("write and check", {
  id, title: id, objective: id, role: "coder", lane: "coder", dependsOn, successCriteria: ["ok"], expectedEvidence: ["diff"],
});
const check = origin("check", ["draft"]);
function lane(summary: ChatBackgroundWorktreeArtifact, merged = false): ChatBackgroundTask {
  return {
    id: "bg-1", target: "coder", task: "draft", status: "done", startedAt: "x", carriedTurns: 0,
    promise: Promise.resolve(), origin: origin("draft", []),
    artifact: {
      id: "a", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0,
      worktree: summary,
      ...(merged ? { mergeReceipts: [{ id: "m", artifactId: "a", taskId: "bg-1", mergedAt: "x", turn: 1, status: "no_changes" as const, edits: [] }] } : {}),
    },
  };
}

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

const changeFields = ["status", "diffStat", "diffSummary"] as const;
describe("NO-PROTO-6: dependency summaries and merge guidance", () => {
  it.each(changeFields)("does not classify inherited %s as a change, but keeps declared strings", async (field) => {
    const decide = (summary: ChatBackgroundWorktreeArtifact) => taskTreeLaneBaseFor(check, [lane(summary)], () => false);
    const clean = decide(worktree());
    expect(clean).toEqual({ kind: "head" });
    for (const value of ["?? invented.md", 42]) {
      expect(await withInherited(field, value, () => decide(worktree()))).toEqual(clean);
    }
    const own = { ...worktree(), [field]: " M actual.md" };
    const changed = { kind: "refused", reason: "dependency_worktree_missing:bg-1" };
    expect(decide(own)).toEqual(changed);
    expect(await withInherited(field, "?? invented.md", () => decide(own))).toEqual(changed);
    // ownField deliberately preserves a caller's base/class declarations below Object.prototype.
    expect(decide(Object.assign(Object.create({ [field]: " M actual.md" }), worktree()))).toEqual(changed);
    expect(decide({ ...worktree(), [field]: 42 } as unknown as ChatBackgroundWorktreeArtifact)).toEqual(clean);
  });

  it("never invents untracked files when a no_changes merge has its own diff but no status", async () => {
    const summary = { ...worktree(), diffStat: "actual.md | 1 +" };
    const decide = (value: ChatBackgroundWorktreeArtifact) => taskTreeLaneBaseFor(check, [lane(value, true)], () => false);
    const clean = { kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"] };
    expect(decide(summary)).toEqual(clean);
    for (const value of ["?? invented.md", 42]) {
      expect(await withInherited("status", value, () => decide(summary))).toEqual(clean);
    }
    const own = { ...summary, status: "?? actual.md" };
    const changed = { ...clean, newFiles: [{ taskId: "bg-1", nodeId: "draft", paths: ["actual.md"] }] };
    expect(decide(own)).toEqual(changed);
    expect(await withInherited("status", "?? invented.md", () => decide(own))).toEqual(changed);
    expect(decide({ ...summary, status: 42 } as unknown as ChatBackgroundWorktreeArtifact)).toEqual(clean);
  });

  it.each(["artifact", "task"] as const)("ignores inherited status on the %s worktree without fabricating a redo", async (source) => {
    const task = (summary: ChatBackgroundWorktreeArtifact): ChatBackgroundTask => {
      const value = lane(summary);
      if (source === "artifact") return value;
      const { artifact: _artifact, ...rest } = value;
      return { ...rest, worktree: summary };
    };
    const note = (summary: ChatBackgroundWorktreeArtifact) => backgroundMergeWorkspaceNote("/repo/sub", task(summary));
    expect(await note(worktree())).toBeUndefined();
    for (const value of ["?? invented.md", 42]) {
      expect(await withInherited("status", value, () => note(worktree()))).toBeUndefined();
    }
    const own = { ...worktree(), status: "?? actual.md" };
    const expected = await note(own);
    expect(expected?.outside).toEqual(["actual.md"]);
    expect(expected?.continueCommand).toContain("/code draft");
    expect(await withInherited("status", "?? invented.md", () => note(own))).toEqual(expected);
    expect(await note({ ...worktree(), status: 42 } as unknown as ChatBackgroundWorktreeArtifact)).toBeUndefined();
  });
});

function record(summary: ChatBackgroundWorktreeArtifact): DurableRunRecord {
  return {
    id: "record", agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" },
    input: { input: "" }, status: "running", sessionId: "session", traceId: "trace", createdAt: "x", updatedAt: "x", checkpoints: [],
    metadata: {
      backgroundArtifacts: [artifact(summary)] as unknown as JsonValue,
      backgroundTasks: [taskRecord(summary)] as unknown as JsonValue,
    },
  };
}
function artifact(summary: ChatBackgroundWorktreeArtifact): ChatSessionBackgroundArtifact {
  return { id: "a", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0, worktree: summary };
}
function taskRecord(summary: ChatBackgroundWorktreeArtifact): ChatSessionBackgroundTaskRecord {
  return { id: "bg-1", target: "coder", task: "draft", status: "done", startedAt: "x", carriedTurns: 0, worktree: summary };
}
const restore = (summary: ChatBackgroundWorktreeArtifact) => {
  const input = record(summary);
  return [restoreBackgroundArtifacts(input)[0]!.worktree!, restoreBackgroundTaskRecords(input)[0]!.worktree!];
};
async function persist(summary: ChatBackgroundWorktreeArtifact): Promise<unknown[]> {
  const updates: unknown[] = [];
  const store = { update: async (_id: string, update: unknown) => { updates.push(update); } } as unknown as DurableRunStore;
  await persistBackgroundArtifacts(store, "record", [artifact(summary)]);
  await persistBackgroundTaskRecords(store, "record", [taskRecord(summary)]);
  return updates;
}

describe("NO-PROTO-6: worktree restoration and normalization", () => {
  it.each([...changeFields, "baseFrom"] as const)("does not copy inherited %s into restored or persisted records", async (field) => {
    const cleanRestore = restore(worktree());
    const cleanPersist = await persist(worktree());
    expect(cleanRestore).toEqual([worktree(), worktree()]);
    expect(cleanPersist).toHaveLength(2);
    for (const value of ["?? invented.md", 42]) {
      const restored = await withInherited(field, value, () => restore(worktree()));
      expect(restored).toEqual(cleanRestore);
      expect(restored.every((summary) => !Object.hasOwn(summary, field))).toBe(true);
      expect(await withInherited(field, value, () => persist(worktree()))).toEqual(cleanPersist);
    }
    const own = { ...worktree(), [field]: "own change" };
    expect(restore(own)).toEqual([own, own]);
    expect(await withInherited(field, "?? invented.md", () => restore(own))).toEqual([own, own]);
    expect(await withInherited(field, "?? invented.md", () => persist(own))).toEqual(await persist(own));
    const declared = Object.assign(Object.create({ [field]: "own change" }), worktree()) as ChatBackgroundWorktreeArtifact;
    expect(restore(declared)).toEqual([own, own]);
    expect(await persist(declared)).toEqual(await persist(own));
    const malformed = { ...worktree(), [field]: 42 } as unknown as ChatBackgroundWorktreeArtifact;
    expect(restore(malformed)).toEqual(cleanRestore);
    expect(await persist(malformed)).toEqual(cleanPersist);
  });
});
