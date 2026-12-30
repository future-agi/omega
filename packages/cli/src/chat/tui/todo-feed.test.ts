import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { foldSocietyTree } from "../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent } from "../../society/contract.js";
import { createRunTally } from "./run-status.js";
import {
  annotateTodoChanges,
  cancelRunningTodoSteps,
  formatTodoArchiveLine,
  formatTodoLine,
  liveJobsProgressKey,
  loadResumedTodoModel,
  sameTodoModel,
  syncTodoModelWithJobs,
  todoHeadLabel,
  todoModelFromSessionRecord,
  todoModelFromSocietyTree,
  type LiveTeamJobLike,
  type TodoModel,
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

  it("sameTodoModel detects identical snapshots and change-badge transitions", () => {
    const base: TodoModel = {
      source: "live",
      doneCount: 1,
      totalCount: 2,
      steps: [
        { id: "a", title: "scan", state: "done" },
        { id: "b", title: "patch", state: "running" },
      ],
    };
    const identical = annotateTodoChanges(base, base);
    expect(sameTodoModel(base, identical)).toBe(true);
    const added = annotateTodoChanges(
      { ...base, totalCount: 3, steps: [...base.steps, { id: "c", title: "test", state: "pending" }] },
      base,
    );
    expect(sameTodoModel(base, added)).toBe(false);
    const cleared = annotateTodoChanges(
      { ...base, totalCount: 3, steps: [...base.steps, { id: "c", title: "test", state: "pending" }] },
      added,
    );
    expect(sameTodoModel(added, cleared)).toBe(false);
    expect(sameTodoModel(cleared, annotateTodoChanges(cleared, cleared))).toBe(true);
  });
});

describe("syncTodoModelWithJobs — live right-rail progress parity", () => {
  it("reconciles a stale 0/14 live plan against live 7/14 right-rail team jobs", () => {
    const stale: TodoModel = {
      source: "live",
      doneCount: 0,
      totalCount: 14,
      steps: Array.from({ length: 14 }, (_, idx) => ({
        id: `part-${idx + 1}`,
        title: `Module ${idx + 1}`,
        state: "pending" as const,
      })),
    };
    const jobAt7: LiveTeamJobLike = {
      kind: "swarm",
      numbers: { all: 14, done: 7, failed: 0, working: 7, waiting: 0, stopped: 0 },
      agents: () =>
        Array.from({ length: 14 }, (_, idx) => ({
          id: `a-${idx + 1}`,
          partId: `part-${idx + 1}`,
          name: `Module ${idx + 1}`,
          task: `Build module ${idx + 1}`,
          ...(idx < 7 ? { end: "done" } : {}),
        })),
    };

    expect(todoHeadLabel(stale)).toBe("▾ plan 0/14");
    const synced = syncTodoModelWithJobs(stale, [jobAt7])!;
    expect(synced.doneCount).toBe(7);
    expect(synced.totalCount).toBe(14);
    expect(todoHeadLabel(synced)).toBe("▾ plan 7/14");
    expect(synced.steps.filter((step) => step.state === "done")).toHaveLength(7);
    expect(synced.steps.filter((step) => step.state === "running")).toHaveLength(7);

    // Unrelated job that merely has the same totalCount MUST NOT advance or complete a fresh plan:
    const unrelatedPlan: TodoModel = {
      source: "live",
      doneCount: 0,
      totalCount: 14,
      steps: Array.from({ length: 14 }, (_, idx) => ({
        id: `plan-${idx + 1}`,
        title: `Custom step ${idx + 1}`,
        state: "pending" as const,
      })),
    };
    const untouched = syncTodoModelWithJobs(unrelatedPlan, [jobAt7])!;
    expect(untouched).toBe(unrelatedPlan);
    expect(untouched.doneCount).toBe(0);
    expect(todoHeadLabel(untouched)).toBe("▾ plan 0/14");

    // When plan/job rootTitle identity matches, progress syncs even if step titles were renamed:
    const titleMatchedPlan: TodoModel = {
      ...unrelatedPlan,
      rootTitle: "Build Neon District",
    };
    const titleMatchedJob: LiveTeamJobLike = {
      ...jobAt7,
      name: "Build Neon District",
    };
    const titleSynced = syncTodoModelWithJobs(titleMatchedPlan, [titleMatchedJob])!;
    expect(titleSynced.doneCount).toBe(7);
    expect(todoHeadLabel(titleSynced)).toBe("▾ plan 7/14");

    // Progress fingerprint changes when done count advances and ignores non-team commands.
    const jobAt8: LiveTeamJobLike = {
      ...jobAt7,
      numbers: { all: 14, done: 8, failed: 0, working: 6, waiting: 0, stopped: 0 },
    };
    expect(liveJobsProgressKey([jobAt7])).not.toBe(liveJobsProgressKey([jobAt8]));
    expect(liveJobsProgressKey([jobAt7])).toBe(
      liveJobsProgressKey([
        jobAt7,
        { kind: "command", numbers: { all: 1, done: 0, failed: 0, working: 1, waiting: 0, stopped: 0 } },
      ]),
    );

    // Inline RunBlock plan header never under-reports done tasks below completed steps.
    vi.useFakeTimers();
    const tally = createRunTally();
    try {
      tally.fitTo({ columns: 120, rows: 34, calm: false, key: true });
      tally.asked("build modules");
      tally.status({ busy: true, statusLabel: "thinking" });
      tally.step({ id: "s1", name: "file_edit", state: "running", detail: "src/mod1.ts", call: "src/mod1.ts" });
      vi.advanceTimersByTime(6_000);
      tally.step({ id: "s1", name: "file_edit", state: "ok", detail: "src/mod1.ts", elapsedMs: 6_000 });
      tally.facts({
        plan: { done: 0, total: 14, steps: synced.steps },
      });
      vi.advanceTimersByTime(6_000);
      const text = tally.getSnapshot().rows.map((row) => row.text).join("\n");
      expect(text).toContain("Plan, 7 of 14 tasks done");
    } finally {
      tally.dispose();
      vi.useRealTimers();
    }
  });

  it("maps agent end 'could not' to failed rather than done", () => {
    const plan: TodoModel = {
      source: "live",
      doneCount: 0,
      totalCount: 2,
      steps: [
        { id: "p1", title: "Patch parser", state: "running" },
        { id: "p2", title: "Run tests", state: "running" },
      ],
    };
    const job: LiveTeamJobLike = {
      kind: "swarm",
      numbers: { all: 2, done: 1, failed: 1, working: 0, waiting: 0, stopped: 0 },
      agents: () => [
        { id: "a1", partId: "p1", name: "Patch parser", task: "Patch parser", end: "done" },
        { id: "a2", partId: "p2", name: "Run tests", task: "Run tests", end: "could not" },
      ],
    };
    const synced = syncTodoModelWithJobs(plan, [job])!;
    expect(synced.steps[0]!.state).toBe("done");
    expect(synced.steps[1]!.state).toBe("failed");
    expect(synced.doneCount).toBe(1);
    expect(todoHeadLabel(synced)).toBe("▾ plan 1/2");
  });

  it("guards against older-board, pre-plan ended, conflicting-title, and non-plan background jobs", () => {
    const freshPlan: TodoModel = {
      source: "live",
      rootTitle: "Refactor checkout",
      startedAt: 5_000,
      doneCount: 0,
      totalCount: 2,
      steps: [
        { id: "part-1", title: "Update cart", state: "pending" },
        { id: "part-2", title: "Fix taxes", state: "pending" },
      ],
    };
    // Older board with colliding generic part-1/part-2 ids must be ignored when activeBoardStartedAt differs:
    const olderBoardJob: LiveTeamJobLike = {
      id: "1000/r1",
      kind: "swarm",
      open: { board: 1_000, group: "r1" },
      startedAt: 1_000,
      endedAt: 6_000,
      numbers: { all: 2, done: 2, failed: 0, working: 0, waiting: 0, stopped: 0 },
      agents: () => [
        { id: "h1", partId: "part-1", name: "Audit auth", task: "Audit auth", end: "done" },
        { id: "h2", partId: "part-2", name: "Audit billing", task: "Audit billing", end: "done" },
      ],
    };
    expect(syncTodoModelWithJobs(freshPlan, [olderBoardJob], { activeBoardStartedAt: 5_000 })).toBe(freshPlan);

    // Job that already ended before the fresh plan started must be ignored even without activeBoardStartedAt:
    const prePlanEndedJob: LiveTeamJobLike = {
      ...olderBoardJob,
      endedAt: 4_000,
    };
    expect(syncTodoModelWithJobs(freshPlan, [prePlanEndedJob])).toBe(freshPlan);

    // Job with a conflicting title on the same board must be ignored even with colliding generic part-1 ids:
    const conflictingTitleJob: LiveTeamJobLike = {
      ...olderBoardJob,
      name: "Audit authentication",
      about: "Audit authentication",
      open: { board: 5_000, group: "r2" },
      endedAt: 6_000,
    };
    expect(syncTodoModelWithJobs(freshPlan, [conflictingTitleJob], { activeBoardStartedAt: 5_000 })).toBe(freshPlan);

    // A completed swarm job must never mark a background task-tree plan complete:
    const bgPlan: TodoModel = {
      ...freshPlan,
      background: true,
    };
    const matchingNameSwarm: LiveTeamJobLike = {
      kind: "swarm",
      name: "Refactor checkout",
      open: { board: 5_000, group: "r3" },
      numbers: { all: 2, done: 2, failed: 0, working: 0, waiting: 0, stopped: 0 },
      agents: () => [
        { id: "h1", partId: "part-1", name: "Update cart", task: "Update cart", end: "done" },
        { id: "h2", partId: "part-2", name: "Fix taxes", task: "Fix taxes", end: "done" },
      ],
    };
    expect(syncTodoModelWithJobs(bgPlan, [matchingNameSwarm], { activeBoardStartedAt: 5_000 })).toBe(bgPlan);
  });

  it("distinguishes symbol-bearing step titles like 'Test C++' and 'Test C#' and never lets success shadow failure", () => {
    const plan: TodoModel = {
      source: "live",
      doneCount: 0,
      totalCount: 2,
      steps: [
        { id: "step-cpp", title: "Test C++", state: "running" },
        { id: "step-cs", title: "Test C#", state: "running" },
      ],
    };
    // Pure title matching (different agent/part ids): `C++` and `C#` must never normalize to the same key.
    const titleOnlyJob: LiveTeamJobLike = {
      kind: "swarm",
      numbers: { all: 2, done: 1, failed: 1, working: 0, waiting: 0, stopped: 0 },
      agents: () => [
        { id: "agent-1", name: "Test C++", task: "Test C++", end: "done" },
        { id: "agent-2", name: "Test C#", task: "Test C#", end: "could not" },
      ],
    };
    const syncedTitleOnly = syncTodoModelWithJobs(plan, [titleOnlyJob])!;
    expect(syncedTitleOnly.steps[0]!.state).toBe("done");
    expect(syncedTitleOnly.steps[1]!.state).toBe("failed");
    expect(syncedTitleOnly.doneCount).toBe(1);
    expect(todoHeadLabel(syncedTitleOnly)).toBe("▾ plan 1/2");

    // Exact step id match must take precedence over title match even when agents share a colliding generic name:
    const collidingNameJob: LiveTeamJobLike = {
      kind: "swarm",
      numbers: { all: 2, done: 1, failed: 1, working: 0, waiting: 0, stopped: 0 },
      agents: () => [
        { id: "agent-1", partId: "step-cpp", name: "worker", task: "Test C++", end: "done" },
        { id: "agent-2", partId: "step-cs", name: "worker", task: "Test C#", end: "could not" },
      ],
    };
    const syncedById = syncTodoModelWithJobs(plan, [collidingNameJob])!;
    expect(syncedById.steps[0]!.state).toBe("done");
    expect(syncedById.steps[1]!.state).toBe("failed");
    expect(syncedById.doneCount).toBe(1);
    expect(todoHeadLabel(syncedById)).toBe("▾ plan 1/2");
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
