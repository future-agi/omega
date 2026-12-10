import { describe, expect, it, vi } from "vitest";
import { createOmega, InMemoryMemoryStore, type DurableRunRecord, type DurableRunStore, type JsonValue, type ModelProvider } from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { backgroundTaskFromRecord, type ChatBackgroundArtifact, type ChatBackgroundTask, type ChatBackgroundMergeReceipt } from "./background-tasks.js";
import { backgroundMergeWorkspaceNote, taskTreeLaneBaseFor } from "./background-worktree-base.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  persistBackgroundArtifacts, persistBackgroundTaskRecords, restoreBackgroundArtifacts, restoreBackgroundTaskRecords,
  type ChatSessionBackgroundTaskRecord,
} from "./session-controls.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

vi.mock("./git-exec.js", () => ({ execGit: async (args: readonly string[]) => args.includes("--show-toplevel") ? "/repo\n" : "sub/\n" }));
const origin = (id: string, dependsOn: readonly string[]) => originForTaskPlanNode("write and check", {
  id, title: id, objective: id, role: "coder", lane: "coder", dependsOn, successCriteria: ["ok"], expectedEvidence: ["diff"],
});
const worktree = { path: "/gone", branch: "b", baseRef: "abc", createdAt: "x", status: "?? outside.md" };
const taskRecord = (): ChatSessionBackgroundTaskRecord => ({
  id: "bg-1", target: "coder", task: "draft", status: "done", startedAt: "x", carriedTurns: 0, origin: origin("draft", []),
});
const artifact = (): ChatBackgroundArtifact => ({
  id: "a", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0,
  origin: origin("draft", []), executionStatus: "done", worktree,
});
const receipt = (status: "applied" | "no_changes" = "applied"): ChatBackgroundMergeReceipt => ({
  id: "m", artifactId: "a", taskId: "bg-1", mergedAt: "x", turn: 1, status, edits: [],
});
const decide = (tasks: readonly ChatBackgroundTask[]) => taskTreeLaneBaseFor(origin("check", ["draft"]), tasks, () => false);
const asTask = (a: ChatBackgroundArtifact) => backgroundTaskFromRecord(taskRecord(), a);
function record(metadata: DurableRunRecord["metadata"] = {}): DurableRunRecord {
  return {
    id: "record", agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" }, input: { input: "" },
    status: "running", sessionId: "session", traceId: "trace", createdAt: "x", updatedAt: "x", checkpoints: [], metadata,
  };
}
function storeFor(initial = record()) {
  let saved = initial;
  const store = {
    list: async () => [],
    update: async (_id: string, update: Partial<DurableRunRecord>) => {
      saved = { ...saved, metadata: { ...saved.metadata, ...update.metadata } };
      return saved;
    },
  } as unknown as DurableRunStore;
  return { store, saved: () => saved };
}
const roundTrip = (value: DurableRunRecord) => JSON.parse(JSON.stringify(value)) as DurableRunRecord;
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
async function runtimeFor(sessionRecord: DurableRunRecord, sessionStore: DurableRunStore) {
  const provider: ModelProvider = { id: "fixture", supports: ["text"], generate: async () => { throw new Error("no model call expected"); } };
  const memory = new InMemoryMemoryStore();
  return createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [provider], memory }), provider, memory, tools: [],
    io: { stdout: { write: () => true }, env: {} }, isTty: false, json: false,
    sessionStore, sessionRecord, sessionId: "session", projectId: "project", workspaceRoot: "/repo/sub",
    getAgentSpec: () => sessionRecord.agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
    worktreeSweepFs: { listCandidates: () => [], directorySizeBytes: () => 0, removeDirectory: () => { throw new Error("no filesystem effects expected"); } },
  });
}

describe("NO-PROTO-6 round 3: merge evidence, checkpoint and hydration", () => {
  it.each(["applied", "no_changes"] as const)("ignores inherited %s mergeReceipts through decisions, persistence and restoration", async (status) => {
    const a = artifact();
    const expected = { kind: "refused", reason: "dependency_worktree_missing:bg-1" };
    expect(decide([asTask(a)])).toEqual(expected);
    const fixture = storeFor();
    const restoredWhilePolluted = await withInherited("mergeReceipts", [receipt(status)], async () => {
      expect(decide([asTask(a)])).toEqual(expected);
      await persistBackgroundArtifacts(fixture.store, "record", [a]);
      return restoreBackgroundArtifacts(record({ backgroundArtifacts: [a] as unknown as JsonValue }));
    });
    const restored = restoreBackgroundArtifacts(roundTrip(fixture.saved()));
    for (const value of [...restored, ...restoredWhilePolluted]) {
      expect(Object.hasOwn(value, "mergeReceipts")).toBe(false);
      expect(decide([asTask(value)])).toEqual(expected);
    }
  });

  it.each(["applied", "no_changes"] as const)("does not copy an inherited receipt status (%s) into merge evidence", async (status) => {
    const { status: _status, ...missingStatus } = receipt();
    const a = { ...artifact(), mergeReceipts: [missingStatus] } as unknown as ChatBackgroundArtifact;
    const fixture = storeFor();
    const restored = await withInherited("status", status, async () => {
      expect(decide([asTask(a)])).toEqual({ kind: "refused", reason: "dependency_worktree_missing:bg-1" });
      await persistBackgroundArtifacts(fixture.store, "record", [a]);
      return restoreBackgroundArtifacts(record({ backgroundArtifacts: [a] as unknown as JsonValue }));
    });
    for (const value of [...restored, ...restoreBackgroundArtifacts(roundTrip(fixture.saved()))]) {
      expect(value.mergeReceipts).toEqual([]);
      expect(decide([asTask(value)]).kind).toBe("refused");
    }
  });

  it("keeps own/base merge evidence and distinguishes applied from no_changes", async () => {
    for (const status of ["applied", "no_changes"] as const) {
      for (const base of [false, true]) {
        const r = base ? Object.create(receipt(status)) as ChatBackgroundMergeReceipt : receipt(status);
        const a = base ? Object.assign(Object.create({ mergeReceipts: [r] }), artifact()) as ChatBackgroundArtifact
          : { ...artifact(), mergeReceipts: [r] };
        const expected = {
          kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"],
          ...(status === "no_changes" ? { newFiles: [{ taskId: "bg-1", nodeId: "draft", paths: ["outside.md"] }] } : {}),
        };
        expect(decide([asTask(a)])).toEqual(expected);
        const fixture = storeFor();
        await persistBackgroundArtifacts(fixture.store, "record", [a]);
        const restored = restoreBackgroundArtifacts(roundTrip(fixture.saved()));
        expect(restored[0]!.mergeReceipts).toEqual([receipt(status)]);
        expect(decide([asTask(restored[0]!)])).toEqual(expected);
      }
    }
  });

  it("captures a merge list once and rejects malformed containers and missing receipt declarations", async () => {
    let reads = 0;
    const a = Object.assign(Object.create({ get mergeReceipts() { reads += 1; return [receipt()]; } }), artifact()) as ChatBackgroundArtifact;
    expect(decide([asTask(a)]).kind).toBe("dependencies");
    expect(reads).toBe(1);
    reads = 0;
    await persistBackgroundArtifacts(storeFor().store, "record", [a]);
    expect(reads).toBe(1);
    for (const mergeReceipts of [null, {}, "receipt", [null], [{}], new Array(1)]) {
      expect(decide([asTask({ ...artifact(), mergeReceipts } as unknown as ChatBackgroundArtifact)]).kind).toBe("refused");
    }
  });

  it("the real runtime checkpoint never saves an inherited task.artifact", async () => {
    const initial = record({ backgroundTasks: [taskRecord()] as unknown as JsonValue });
    const fixture = storeFor(initial);
    const runtime = await runtimeFor(initial, fixture.store);
    expect(runtime.tasks).toHaveLength(1);
    expect(Object.hasOwn(runtime.tasks[0]!, "artifact")).toBe(false);
    const injected = { ...artifact(), taskId: "bg-99" };
    await withInherited("artifact", injected, () => runtime.checkpointBackgroundArtifacts());
    // Remove pollution before JSON and real runtime restoration, so laundering would be observable.
    const saved = roundTrip(fixture.saved());
    expect(restoreBackgroundArtifacts(saved)).toEqual([]);
    const resumed = await runtimeFor(saved, storeFor(saved).store);
    expect(resumed.tasks.map((task) => task.id)).toEqual(["bg-1"]);
    expect(decide(resumed.tasks)).toEqual({ kind: "head" });
    expect(await backgroundMergeWorkspaceNote("/repo/sub", resumed.tasks[0]!)).toBeUndefined();
    // Positive control traverses the identical checkpoint path, including a caller-base declaration.
    Object.setPrototypeOf(runtime.tasks[0]!, { artifact: artifact() });
    await runtime.checkpointBackgroundArtifacts();
    expect(restoreBackgroundArtifacts(roundTrip(fixture.saved()))[0]!.worktree).toEqual(worktree);
  });

  it.each(["backgroundArtifacts", "backgroundTasks", "metadata"] as const)("ignores inherited top-level %s during hydration and subsequent persistence", async (field) => {
    const lists = { backgroundArtifacts: [artifact()], backgroundTasks: [{ ...taskRecord(), worktree }] };
    const initial = record();
    if (field === "metadata") Reflect.deleteProperty(initial, "metadata");
    const injected = field === "metadata" ? lists : lists[field];
    const fixture = storeFor(record());
    const hydrated = await withInherited(field, injected, async () => {
      const artifacts = restoreBackgroundArtifacts(initial);
      const tasks = restoreBackgroundTaskRecords(initial);
      await persistBackgroundArtifacts(fixture.store, "record", artifacts);
      await persistBackgroundTaskRecords(fixture.store, "record", tasks);
      return { artifacts, tasks };
    });
    expect(hydrated).toEqual({ artifacts: [], tasks: [] });
    const saved = roundTrip(fixture.saved());
    const resumed = await runtimeFor(saved, storeFor(saved).store);
    expect(resumed.tasks).toEqual([]);
    expect(decide(resumed.tasks)).toEqual({ kind: "head" });
  });

  it("retains own/base background lists and metadata, while rejecting malformed containers", () => {
    const lists = { backgroundArtifacts: [artifact()], backgroundTasks: [{ ...taskRecord(), worktree }] };
    for (const metadata of [lists, Object.create(lists)]) {
      const initial = record(metadata);
      expect(restoreBackgroundArtifacts(initial)).toEqual(lists.backgroundArtifacts);
      expect(restoreBackgroundTaskRecords(initial)).toEqual(lists.backgroundTasks);
      Reflect.deleteProperty(initial, "metadata");
      Object.setPrototypeOf(initial, { metadata });
      expect(restoreBackgroundArtifacts(initial)).toEqual(lists.backgroundArtifacts);
      expect(restoreBackgroundTaskRecords(initial)).toEqual(lists.backgroundTasks);
    }
    for (const metadata of [null, [], "bad", { backgroundArtifacts: {}, backgroundTasks: "bad" }]) {
      const initial = record(metadata as DurableRunRecord["metadata"]);
      expect(restoreBackgroundArtifacts(initial)).toEqual([]);
      expect(restoreBackgroundTaskRecords(initial)).toEqual([]);
    }
  });
});
