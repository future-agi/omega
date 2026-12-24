import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { foldSocietyTree } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent } from "../../society/contract.js";
import {
  annotateTodoChanges,
  cancelRunningTodoSteps,
  formatTodoArchiveLine,
  formatTodoLine,
  loadResumedTodoModel,
  todoModelFromSessionRecord,
  todoModelFromSocietyTree,
  type TodoSessionRecordLike,
} from "./todo-feed.js";

// ---------------------------------------------------------------------------
// LIVE — statuses flip only on execution events (never model claims).
// ---------------------------------------------------------------------------

const PLAN_EVENTS: readonly SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "fix the parser" },
  { kind: "plan", nodeId: "n1", parentId: "root", title: "scan repo" },
  { kind: "plan", nodeId: "n2", parentId: "root", title: "patch parser" },
  { kind: "plan", nodeId: "n3", parentId: "root", title: "run suite" },
];

describe("annotateTodoChanges", () => {
  const base = todoModelFromSocietyTree(foldSocietyTree(PLAN_EVENTS))!;

  it("marks added and retargeted nodes but not state-only changes", () => {
    const next = todoModelFromSocietyTree(foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "fix the parser" },
      { kind: "plan", nodeId: "n1", parentId: "root", title: "scan repo" },
      { kind: "plan", nodeId: "n2", parentId: "root", title: "patch parser and lexer" },
      { kind: "plan", nodeId: "n3", parentId: "root", title: "run suite" },
      { kind: "plan", nodeId: "n4", parentId: "root", title: "recheck edge cases" },
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "scout" },
    ]))!;

    const annotated = annotateTodoChanges(next, base);
    expect(annotated.steps.find((step) => step.id === "n4")?.change).toBe("added");
    expect(annotated.steps.find((step) => step.id === "n2")?.change).toBe("revised");
    expect(annotated.steps.find((step) => step.id === "n1")?.change).toBeUndefined();
  });

  it("does not mark the first render wholesale", () => {
    expect(annotateTodoChanges(base, undefined).steps.every((step) => step.change === undefined)).toBe(true);
  });
});

describe("todoModelFromSocietyTree — live fold of execution events", () => {
  it("planned/running/settled steps come straight from the event stream", () => {
    const tree = foldSocietyTree([
      ...PLAN_EVENTS,
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "scout" },
      { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true },
      { kind: "rollup", nodeId: "n1", summary: "scanned" },
      { kind: "agent.start", nodeId: "n2", agentId: "a2", label: "coder" },
    ]);
    const model = todoModelFromSocietyTree(tree);
    expect(model).toBeDefined();
    expect(model!.source).toBe("live");
    expect(model!.totalCount).toBe(3);
    expect(model!.doneCount).toBe(1);
    expect(model!.steps.map((s) => s.state)).toEqual(["done", "running", "pending"]);
    expect(formatTodoLine(model!)).toBe("▾ plan 1/3 · ✓ scan repo · ⟳ patch parser · ○ run suite");
  });

  it("a failed agent.end settles its step as failed (via rollup)", () => {
    const tree = foldSocietyTree([
      ...PLAN_EVENTS,
      { kind: "agent.start", nodeId: "n2", agentId: "a2", label: "coder" },
      { kind: "agent.end", nodeId: "n2", agentId: "a2", ok: false, summary: "compile error" },
      { kind: "rollup", nodeId: "n2", summary: "failed" },
    ]);
    const model = todoModelFromSocietyTree(tree)!;
    expect(model.steps.find((s) => s.id === "n2")!.state).toBe("failed");
    expect(model.doneCount).toBe(0);
  });

  it("all agents ended (no rollup yet) settles by the agents' own end events", () => {
    const tree = foldSocietyTree([
      ...PLAN_EVENTS,
      { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "scout" },
      { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true },
      { kind: "agent.start", nodeId: "n3", agentId: "a3", label: "runner" },
      { kind: "agent.end", nodeId: "n3", agentId: "a3", ok: false },
    ]);
    const model = todoModelFromSocietyTree(tree)!;
    expect(model.steps.find((s) => s.id === "n1")!.state).toBe("done");
    expect(model.steps.find((s) => s.id === "n3")!.state).toBe("failed");
  });

  it("no decomposition → no plan (undefined for empty and root-only trees)", () => {
    expect(todoModelFromSocietyTree(undefined)).toBeUndefined();
    expect(todoModelFromSocietyTree(EMPTY_SOCIETY_TREE)).toBeUndefined();
    expect(todoModelFromSocietyTree(foldSocietyTree([{ kind: "plan", nodeId: "root", title: "solo" }]))).toBeUndefined();
  });

  it("nested sub-steps flatten in planned order; long titles truncate", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "goal" },
      { kind: "plan", nodeId: "a", parentId: "root", title: "first" },
      { kind: "plan", nodeId: "a1", parentId: "a", title: "x".repeat(60) },
      { kind: "plan", nodeId: "b", parentId: "root", title: "second" },
    ]);
    const model = todoModelFromSocietyTree(tree)!;
    expect(model.steps.map((s) => s.id)).toEqual(["a", "a1", "b"]);
    const long = model.steps.find((s) => s.id === "a1")!;
    expect(long.title.length).toBeLessThanOrEqual(36);
    expect(long.title.endsWith("…")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// RESUMED — checked state rebuilt from PERSISTED receipts + lane records.
// ---------------------------------------------------------------------------

function planNode(id: string, title: string, lane = "coder"): JsonObject {
  return { id, title, objective: `${title} objective`, role: "coder", lane, dependsOn: [], successCriteria: [], expectedEvidence: [] };
}

function dispatchReceipt(overrides: Partial<Record<string, unknown>> = {}): JsonObject {
  return {
    ok: true,
    protocol: "omega-chat-task-dispatch/v0",
    planProtocol: "omega-chat-task-plan/v0",
    mode: "tree",
    task: "fix the parser",
    rationale: "multi-step",
    nodes: [planNode("n1", "scan repo"), planNode("n2", "patch parser"), planNode("n3", "run suite")],
    started: [{ nodeId: "n1", title: "scan repo", lane: "coder", agent: "coder", taskId: "bg-1", status: "running" }],
    failed: [],
    deferred: [
      { id: "n2", title: "patch parser", reason: "waiting_on_dependencies" },
      { id: "n3", title: "run suite", reason: "waiting_on_dependencies" },
    ],
    ...overrides,
  } as JsonObject;
}

function sessionRecord(input: {
  readonly sessionId?: string;
  readonly receipt?: JsonObject;
  readonly backgroundTasks?: readonly JsonObject[];
}): TodoSessionRecordLike {
  const metadata: JsonObject = {
    chatSessionId: input.sessionId ?? "sess-1",
    ...(input.receipt !== undefined
      ? {
          taskTreeReceipts: [
            {
              id: "task-tree-turn-1-run-1-result-1-0",
              protocol: "omega-chat-task-tree-receipt/v0",
              tool: "dispatch_task_tree",
              createdAt: "2026-07-05T00:00:00.000Z",
              turn: 1,
              runId: "run-1",
              resultId: "result-1",
              task: "fix the parser",
              nodeCount: 3,
              receipt: input.receipt,
            },
          ],
        }
      : {}),
    ...(input.backgroundTasks !== undefined ? { backgroundTasks: [...input.backgroundTasks] } : {}),
  };
  return { metadata };
}

function laneRecord(id: string, nodeId: string, status: string): JsonObject {
  return {
    id,
    target: "coder",
    task: "node work",
    status,
    startedAt: "2026-07-05T00:00:00.000Z",
    carriedTurns: 0,
    origin: {
      protocol: "omega-chat-background-task-origin/v0",
      source: "dispatch_task_tree",
      rootTask: "fix the parser",
      planProtocol: "omega-chat-task-plan/v0",
      dispatchProtocol: "omega-chat-task-dispatch/v0",
      node: { id: nodeId, title: "t", role: "coder", lane: "coder", dependsOn: [], successCriteria: [], expectedEvidence: [] },
    },
  };
}

describe("todoModelFromSessionRecord — resume re-renders checked state from receipts", () => {
  it("completed lanes check their steps; unlaunched steps stay pending", () => {
    const record = sessionRecord({
      receipt: dispatchReceipt(),
      backgroundTasks: [laneRecord("bg-1", "n1", "done")],
    });
    const model = todoModelFromSessionRecord(record)!;
    expect(model.source).toBe("resumed");
    expect(model.steps.map((s) => [s.id, s.state])).toEqual([
      ["n1", "done"],
      ["n2", "pending"],
      ["n3", "pending"],
    ]);
    expect(formatTodoLine(model)).toBe("▾ plan 1/3 · ✓ scan repo · ○ patch parser · ○ run suite");
  });

  it("failed and cancelled lanes render honestly; a persisted 'running' lane is resumable, never done", () => {
    const record = sessionRecord({
      receipt: dispatchReceipt({
        started: [
          { nodeId: "n1", taskId: "bg-1" },
          { nodeId: "n2", taskId: "bg-2" },
          { nodeId: "n3", taskId: "bg-3" },
        ],
      }),
      backgroundTasks: [
        laneRecord("bg-1", "n1", "failed"),
        laneRecord("bg-2", "n2", "cancelled"),
        laneRecord("bg-3", "n3", "running"), // restore folds this to stale (no live promise)
      ],
    });
    const model = todoModelFromSessionRecord(record)!;
    expect(model.steps.map((s) => s.state)).toEqual(["failed", "cancelled", "stale"]);
    expect(model.doneCount).toBe(0);
  });

  it("a started node with no surviving lane record shows resumable (↻), not done", () => {
    const model = todoModelFromSessionRecord(sessionRecord({ receipt: dispatchReceipt() }))!;
    expect(model.steps.find((s) => s.id === "n1")!.state).toBe("stale");
  });

  it("dispatch-time failures mark the step failed even without a lane record", () => {
    const model = todoModelFromSessionRecord(
      sessionRecord({ receipt: dispatchReceipt({ started: [], failed: [{ nodeId: "n2", title: "patch parser", lane: "coder", reason: "spawn_failed" }] }) }),
    )!;
    expect(model.steps.find((s) => s.id === "n2")!.state).toBe("failed");
  });

  it("no persisted receipt (or an unparseable one) → no panel", () => {
    expect(todoModelFromSessionRecord(undefined)).toBeUndefined();
    expect(todoModelFromSessionRecord(sessionRecord({}))).toBeUndefined();
    expect(todoModelFromSessionRecord(sessionRecord({ receipt: { protocol: "wrong" } as JsonObject }))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Formatting + loader seams.
// ---------------------------------------------------------------------------

describe("formatting", () => {
  it("the archive line is the same honest snapshot with the folded marker", () => {
    const model = todoModelFromSocietyTree(
      foldSocietyTree([
        ...PLAN_EVENTS,
        { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "scout" },
        { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true },
        { kind: "rollup", nodeId: "n1", summary: "ok" },
      ]),
    )!;
    expect(formatTodoArchiveLine(model)).toBe("▸ plan 1/3 · ✓ scan repo · ○ patch parser · ○ run suite");
  });
});

describe("loadResumedTodoModel — injectable record source, fail-soft", () => {
  it("finds the session's record by chat-session id and rebuilds the checklist", async () => {
    const records = [
      sessionRecord({ sessionId: "other" }),
      sessionRecord({ sessionId: "sess-9", receipt: dispatchReceipt(), backgroundTasks: [laneRecord("bg-1", "n1", "done")] }),
    ];
    const model = await loadResumedTodoModel({
      sessionId: "sess-9",
      workspaceRoot: "/nonexistent",
      listRecords: async () => records,
    });
    expect(model).toBeDefined();
    expect(model!.doneCount).toBe(1);
  });

  it("unknown session or a throwing store resolves undefined (never throws)", async () => {
    await expect(
      loadResumedTodoModel({ sessionId: "missing", workspaceRoot: "/nonexistent", listRecords: async () => [] }),
    ).resolves.toBeUndefined();
    await expect(
      loadResumedTodoModel({
        sessionId: "sess-1",
        workspaceRoot: "/nonexistent",
        listRecords: async () => {
          throw new Error("corrupt store");
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("an interrupted plan", () => {
  it("marks running steps cancelled and leaves the rest", () => {
    const model = todoModelFromSocietyTree(foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "goal" },
      { kind: "plan", nodeId: "a", parentId: "root", title: "done step" },
      { kind: "plan", nodeId: "b", parentId: "root", title: "running step" },
      { kind: "plan", nodeId: "c", parentId: "root", title: "pending step" },
      { kind: "agent.start", nodeId: "a", agentId: "w1", label: "w1" },
      { kind: "agent.end", nodeId: "a", agentId: "w1", ok: true },
      { kind: "agent.start", nodeId: "b", agentId: "w2", label: "w2" },
    ]))!;
    const cancelled = cancelRunningTodoSteps(model);
    expect(cancelled.steps.map((step) => step.state)).toEqual(["done", "cancelled", "pending"]);
    expect(formatTodoArchiveLine(cancelled)).not.toContain("⟳");
    expect(formatTodoArchiveLine(cancelled)).toContain("⊘ running step");
  });

  it("returns the same model when nothing is running", () => {
    const model = todoModelFromSocietyTree(foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "goal" },
      { kind: "plan", nodeId: "a", parentId: "root", title: "pending step" },
    ]))!;
    expect(cancelRunningTodoSteps(model)).toBe(model);
  });
});
