import { describe, expect, it, vi } from "vitest";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { BackgroundTaskToolStartResult, BackgroundTaskToolStartSpec } from "./background-task-tool.js";

const load = () => import("./orchestration-script-lanes.js");

const request = { runId: "osr-aaaaaaaaaaaaaaaa", stepId: "agent/x/0", agentId: "researcher", prompt: "look" };

function fakeRuntime(options: { readonly start: BackgroundTaskToolStartResult; readonly settle?: (task: ChatBackgroundTask) => void }) {
  const tasks: ChatBackgroundTask[] = [];
  const started: BackgroundTaskToolStartSpec[] = [];
  const cancelled: string[] = [];
  let finish: () => void = () => undefined;
  return {
    tasks,
    started,
    cancelled,
    finish: () => finish(),
    runtime: {
      async startBackgroundTaskFromTool(spec: BackgroundTaskToolStartSpec): Promise<BackgroundTaskToolStartResult> {
        started.push(spec);
        if (options.start.ok && options.start.id !== undefined) {
          const task: ChatBackgroundTask = {
            id: options.start.id, target: spec.agentId, task: spec.task, status: "running", startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0,
            promise: new Promise<void>((resolve) => { finish = () => { options.settle?.(task); resolve(); }; })
          };
          tasks.push(task);
        }
        return options.start;
      },
      getBackgroundTasks: () => tasks,
      async cancelBackgroundTask(id: string): Promise<string> {
        cancelled.push(id);
        const task = tasks.find((candidate) => candidate.id === id);
        if (task !== undefined) task.status = "cancelled";
        finish();
        return "cancelled";
      }
    }
  };
}

describe("createBackgroundLaneLauncher", () => {
  it("loads the lane launcher without loading the journal", async () => {
    vi.resetModules();
    vi.doMock("./orchestration-script-journal.js", () => {
      throw new Error("The lane launcher must not load the journal");
    });
    try {
      expect((await load()).createBackgroundLaneLauncher).toBeTypeOf("function");
    } finally {
      vi.doUnmock("./orchestration-script-journal.js");
      vi.resetModules();
    }
  });

  it("starts a background lane and maps a done lane to succeeded", async () => {
    const { createBackgroundLaneLauncher } = await load();
    const fake = fakeRuntime({ start: { ok: true, id: "bg-1" }, settle: (task) => { task.status = "done"; task.result = "found it"; } });
    const pending = createBackgroundLaneLauncher(fake.runtime).launch(request, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    fake.finish();
    expect(await pending).toEqual({ status: "succeeded", text: "found it", laneTaskId: "bg-1" });
    expect(fake.started).toEqual([{ agentId: "researcher", task: "look", requireReadOnly: true }]);
  });

  it("maps a failed lane, a refused start and a deferred start", async () => {
    const { createBackgroundLaneLauncher } = await load();
    const failing = fakeRuntime({ start: { ok: true, id: "bg-2" }, settle: (task) => { task.status = "failed"; task.error = "boom"; } });
    const failed = createBackgroundLaneLauncher(failing.runtime).launch(request, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    failing.finish();
    expect(await failed).toEqual({ status: "failed", error: "boom", laneTaskId: "bg-2" });
    const refused = fakeRuntime({ start: { ok: false, reason: "unknown_agent:x" } });
    expect(await createBackgroundLaneLauncher(refused.runtime).launch(request, new AbortController().signal)).toEqual({ status: "failed", error: "unknown_agent:x" });
    const deferred = fakeRuntime({ start: { ok: false, deferred: true, reason: "tool_budget_exhausted" } });
    expect(await createBackgroundLaneLauncher(deferred.runtime).launch(request, new AbortController().signal)).toEqual({ status: "deferred", reason: "tool_budget_exhausted" });
  });

  it("cancels the lane through the runtime when the run aborts", async () => {
    const { createBackgroundLaneLauncher } = await load();
    const fake = fakeRuntime({ start: { ok: true, id: "bg-3" } });
    const controller = new AbortController();
    const pending = createBackgroundLaneLauncher(fake.runtime).launch(request, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect(await pending).toMatchObject({ status: "cancelled", laneTaskId: "bg-3" });
    expect(fake.cancelled).toEqual(["bg-3"]);
  });

  it("cancels a lane when the run aborts while the lane is starting", async () => {
    const { createBackgroundLaneLauncher } = await load();
    let finish: () => void = () => undefined;
    const record: ChatBackgroundTask = {
      id: "bg-1", target: "researcher", task: "look", status: "running", startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0,
      promise: new Promise<void>((resolve) => { finish = resolve; })
    };
    const cancels: Array<readonly [string, boolean | undefined]> = [];
    let releaseStart: () => void = () => undefined;
    const runtime = {
      async startBackgroundTaskFromTool(): Promise<BackgroundTaskToolStartResult> {
        await new Promise<void>((resolve) => { releaseStart = resolve; });
        return { ok: true, id: "bg-1" };
      },
      getBackgroundTasks: () => [record],
      async cancelBackgroundTask(id: string, force?: boolean): Promise<string> {
        cancels.push([id, force]);
        record.status = "cancelled";
        finish();
        return "cancelled";
      }
    };
    const controller = new AbortController();
    const pending = createBackgroundLaneLauncher(runtime).launch(request, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 2));
    controller.abort();
    releaseStart();
    const outcome = await Promise.race([pending, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 300))]);
    try {
      expect(outcome).toMatchObject({ status: "cancelled", laneTaskId: "bg-1" });
      expect(cancels).toEqual([["bg-1", false]]);
    } finally {
      record.status = "done";
      finish();
      await pending;
    }
  });

  it("maps cancelled_before_start to a cancelled outcome", async () => {
    const { createBackgroundLaneLauncher } = await load();
    const fake = fakeRuntime({ start: { ok: false, id: "bg-1", status: "cancelled", reason: "cancelled_before_start" } });
    expect(await createBackgroundLaneLauncher(fake.runtime).launch(request, new AbortController().signal))
      .toMatchObject({ status: "cancelled", laneTaskId: "bg-1" });
  });
});
