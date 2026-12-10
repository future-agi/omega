import { describe, expect, it } from "vitest";
import {
  CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  type ChatBackgroundTaskOrigin,
} from "./background-task-origin.js";
import {
  createBackgroundTaskInspectionTool,
  OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
} from "./background-task-inspection-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";

const origin: ChatBackgroundTaskOrigin = {
  protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  source: "dispatch_task_tree",
  rootTask: "Wire chat organs.",
  planProtocol: "omega-chat-task-plan/v0",
  dispatchProtocol: "omega-chat-task-dispatch/v0",
  node: {
    id: "inspect",
    title: "Inspect seams",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Seams identified."],
    expectedEvidence: ["file refs"],
  },
};

const doneTask: ChatBackgroundTask = {
  id: "bg-1",
  target: "researcher",
  task: "Inspect seams",
  status: "done",
  startedAt: "2026-06-29T00:00:00.000Z",
  carriedTurns: 2,
  completedAt: "2026-06-29T00:00:01.000Z",
  result: "artifact result",
  promise: Promise.resolve(),
  origin,
  artifact: {
    id: "artifact-bg-1",
    taskId: "bg-1",
    agent: "researcher",
    scope: "read-only",
    task: "Inspect seams",
    result: "artifact result",
    createdAt: "2026-06-29T00:00:01.000Z",
    carriedTurns: 2,
    origin,
  },
};

function runningTask(id: string): ChatBackgroundTask {
  return {
    id,
    target: "researcher",
    task: `Inspect ${id}`,
    status: "running",
    startedAt: "2026-06-29T00:00:00.000Z",
    carriedTurns: 0,
    promise: Promise.resolve(),
  };
}

describe("background task inspection tool", () => {
  it("lists tasks with team receipts and task-tree origins", async () => {
    const tool = createBackgroundTaskInspectionTool({
      getTasks: () => [doneTask],
    });

    expect(tool.annotations).toMatchObject({
      readOnly: true,
      risk: "low",
      approval: { mode: "never" },
    });

    const out = await tool.execute({}, {} as never) as Record<string, unknown>;
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
      mode: "list",
      counts: { total: 1, done: 1 },
    });
    expect(JSON.stringify(out)).toContain("omega-chat-background-task-origin/v0");
    expect(JSON.stringify(out)).toContain("artifact-bg-1");
  });

  it("skips waiting for a terminal target and reports terminal/artifact readiness explicitly", async () => {
    const allTaskWaits: number[] = [];
    const selectedTaskWaits: Array<{ id: string; maxMs: number }> = [];
    const tool = createBackgroundTaskInspectionTool({
      getTasks: () => [doneTask],
      waitForRunningTasks: async (maxMs) => {
        allTaskWaits.push(maxMs);
      },
      waitForTask: async (id, maxMs) => {
        selectedTaskWaits.push({ id, maxMs });
      },
    });

    const out = await tool.execute({ id: "bg-1", waitMs: 9999 }, {} as never) as Record<string, unknown>;
    expect(allTaskWaits).toEqual([]);
    expect(selectedTaskWaits).toEqual([]);
    expect(out).toMatchObject({
      ok: true,
      mode: "detail",
      id: "bg-1",
      waitMs: 2000,
      terminal: true,
      artifactReady: true,
      teamArtifact: {
        artifact: {
          id: "artifact-bg-1",
          origin: { node: { id: "inspect" } },
        },
      },
    });
  });

  it("reports an existing running task as a successful non-terminal status read", async () => {
    const task = runningTask("bg-running");
    const tool = createBackgroundTaskInspectionTool({
      getTasks: () => [task],
    });

    const out = await tool.execute({ id: task.id }, {} as never) as Record<string, unknown>;
    expect(out).toMatchObject({
      ok: true,
      mode: "detail",
      id: task.id,
      terminal: false,
      artifactReady: false,
      reason: "running",
      task: { status: "running" },
    });
    expect(JSON.stringify(out)).not.toContain("inspect again");
    expect(JSON.stringify(out)).not.toContain("with a waitMs value");
  });

  it("waits only for the selected running task, never unrelated lanes", async () => {
    const selected = runningTask("bg-selected");
    const unrelated = runningTask("bg-unrelated");
    const allTaskWaits: number[] = [];
    const selectedTaskWaits: Array<{ id: string; maxMs: number }> = [];
    const tool = createBackgroundTaskInspectionTool({
      getTasks: () => [selected, unrelated],
      waitForRunningTasks: async (maxMs) => {
        allTaskWaits.push(maxMs);
      },
      waitForTask: async (id, maxMs) => {
        selectedTaskWaits.push({ id, maxMs });
        selected.status = "done";
        selected.completedAt = "2026-06-29T00:00:01.000Z";
      },
    });

    const out = await tool.execute({ id: selected.id, waitMs: 1500 }, {} as never) as Record<string, unknown>;
    expect(allTaskWaits).toEqual([]);
    expect(selectedTaskWaits).toEqual([{ id: selected.id, maxMs: 1500 }]);
    expect(out).toMatchObject({
      ok: true,
      terminal: true,
      artifactReady: false,
      task: { id: selected.id, status: "done" },
    });
    expect(out).not.toMatchObject({ task: { id: unrelated.id } });
  });

  it("fails closed when the background runtime is not ready", async () => {
    const tool = createBackgroundTaskInspectionTool({
      getTasks: () => undefined,
    });

    await expect(tool.execute({}, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
  });
});
