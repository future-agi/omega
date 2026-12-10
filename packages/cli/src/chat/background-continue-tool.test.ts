import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";

const load = () => import("./background-continue-tool.js");

const noModel: ModelProvider = {
  id: "fixture-no-model",
  async generate() {
    throw new Error("no model call expected");
  },
} as unknown as ModelProvider;

describe("continue_background_task tool", () => {
  it("continue_background_task forwards id and message to the runtime", async () => {
    const { createBackgroundContinueTool } = await load();
    const requests: Array<{ readonly id: string; readonly message: string }> = [];
    const tool = createBackgroundContinueTool((request) => {
      requests.push(request);
      return { ok: true, mode: "continued", id: request.id, status: "running", attempt: 2 };
    });
    expect(tool.name).toBe("continue_background_task");
    expect(tool.annotations).toMatchObject({ risk: "high", approval: { mode: "on-risk" }, readOnly: false });
    await expect(tool.execute({ id: " bg-3 ", message: "  also cover the error path " }, {} as never)).resolves.toMatchObject({
      ok: true,
      id: "bg-3",
      mode: "continued",
    });
    expect(requests).toEqual([{ id: "bg-3", message: "also cover the error path" }]);
  });

  it("continue_background_task refuses an empty message without calling the runtime", async () => {
    const { createBackgroundContinueTool } = await load();
    let calls = 0;
    const tool = createBackgroundContinueTool(() => {
      calls += 1;
      return { ok: true };
    });
    await expect(tool.execute({ id: "bg-1", message: "   " }, {} as never)).resolves.toMatchObject({ ok: false, reason: "missing_message" });
    await expect(tool.execute({ message: "go" }, {} as never)).resolves.toMatchObject({ ok: false, reason: "missing_id" });
    expect(calls).toBe(0);
  });

  it("createChatAutonomyTools registers continue_background_task and reports background_runtime_not_ready before attach", async () => {
    await load();
    const autonomy = createChatAutonomyTools({ provider: noModel });
    const tool = autonomy.tools.find((entry) => entry.name === "continue_background_task");
    expect(tool).toBeDefined();
    await expect(tool?.execute({ id: "bg-1", message: "continue" }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });

    // a runtime without continueBackgroundTask (older test doubles) is still not ready
    autonomy.attachBackgroundRuntime({
      startBackgroundTaskFromTool: async () => ({ ok: false }),
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => {},
      recordTaskTreeNodeArtifact: () => ({ ok: false }),
      prepareMergeTask: (id: string) => ({ id }),
    } as never);
    await expect(tool?.execute({ id: "bg-1", message: "continue" }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });

    const seen: unknown[] = [];
    autonomy.attachBackgroundRuntime({
      startBackgroundTaskFromTool: async () => ({ ok: false }),
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => {},
      recordTaskTreeNodeArtifact: () => ({ ok: false }),
      prepareMergeTask: (id: string) => ({ id }),
      continueBackgroundTask: async (request: unknown) => {
        seen.push(request);
        return { ok: false, id: "bg-1", reason: "not_found" };
      },
    } as never);
    await expect(tool?.execute({ id: "bg-1", message: "continue" }, {} as never)).resolves.toEqual({ ok: false, id: "bg-1", reason: "not_found" });
    // a model-issued continue is always framed as the main chat agent, never the operator
    expect(seen).toEqual([{ id: "bg-1", message: "continue", source: "chat-agent" }]);
  });
});
