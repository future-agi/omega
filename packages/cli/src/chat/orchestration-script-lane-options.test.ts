import { InMemoryOmegaDurableTaskJournalStore, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { createLaneFixture, readFixtureTool, reply, RESEARCHER, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createBackgroundLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";

const RUN_ID = "osr-aaaaaaaaaaaaaaaa";
const SCRIPT = 'return await agent("inspect the fixture");';
const context = {} as ToolExecutionContext;

function toolWithFakeRuntime() {
  const starts: BackgroundTaskToolStartSpec[] = [];
  const tasks: ChatBackgroundTask[] = [];
  const runtime = {
    async startBackgroundTaskFromTool(spec: BackgroundTaskToolStartSpec) {
      starts.push(spec);
      const id = `bg-${tasks.length + 1}`;
      tasks.push({
        id, target: spec.agentId, task: spec.task, status: "done", result: "fixture result",
        startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(),
      });
      return { ok: true, id };
    },
    getBackgroundTasks: () => tasks,
  };
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: (options) => createBackgroundLaneLauncher(runtime, options),
    getSubagents: () => [RESEARCHER],
    openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_ID,
  });
  return { tool, starts };
}

describe("orchestration script lane options", () => {
  it.each([0, 201, 1.5, "8", null])("refuses laneToolCalls %j before launching a lane", async (laneToolCalls) => {
    const { tool, starts } = toolWithFakeRuntime();
    const result = await tool.execute({ script: SCRIPT, laneToolCalls }, context);
    expect(result).toMatchObject({
      ok: false, status: "refused", reason: "invalid_lane_tool_calls",
      error: expect.stringMatching(/laneToolCalls .*1 to 200/),
    });
    expect(starts).toEqual([]);
  });

  it("refuses a non-boolean carryHistory before launching a lane", async () => {
    const { tool, starts } = toolWithFakeRuntime();
    const result = await tool.execute({ script: SCRIPT, carryHistory: "yes" }, context);
    expect(result).toMatchObject({
      ok: false, status: "refused", reason: "invalid_carry_history",
      error: expect.stringMatching(/carryHistory .*true or false/),
    });
    expect(starts).toEqual([]);
  });

  it.each([
    { input: { laneToolCalls: 1, carryHistory: false }, maxToolCalls: 1, carryHistory: false },
    { input: { laneToolCalls: 200, carryHistory: true }, maxToolCalls: 200, carryHistory: true },
    { input: {}, maxToolCalls: undefined, carryHistory: false },
  ])("passes $input to the background start spec", async ({ input, maxToolCalls, carryHistory }) => {
    const { tool, starts } = toolWithFakeRuntime();
    const result = await tool.execute({ script: SCRIPT, ...input }, context);
    expect(result).toMatchObject({ ok: true, status: "done", result: "fixture result" });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "researcher", task: "inspect the fixture", carryHistory });
    if (maxToolCalls === undefined) expect(starts[0]).not.toHaveProperty("maxToolCalls");
    else expect(starts[0]).toHaveProperty("maxToolCalls", maxToolCalls);
  });
});

describe("background lane launch options", () => {
  it.each([1, undefined])("enforces the per-lane tool budget %s without a shared allowance", async (maxToolCalls) => {
    const provider = new ScriptedProvider([
      () => ({
        content: "checking fixtures",
        toolCalls: ["read-1", "read-2"].map((id) => ({ id, name: "read_fixture", arguments: {} })),
      }),
      reply("fixture artifact"),
    ]);
    let executions = 0;
    const { runtime } = await createLaneFixture({ provider, tools: [readFixtureTool(() => { executions += 1; })] });
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher", task: "inspect the fixture", ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    });
    expect(started.ok).toBe(true);
    await settle(runtime);

    expect(runtime.tasks[0]).toMatchObject({ status: "done", result: "fixture artifact" });
    const toolResults = provider.requests[1]?.filter((message) => message.role === "tool");
    expect(toolResults?.map((message) => message.toolCallId)).toEqual(["read-1", "read-2"]);
    expect(JSON.parse(String(toolResults?.[0]?.content))).toMatchObject({ ok: true });
    expect(JSON.parse(String(toolResults?.[1]?.content))).toMatchObject(maxToolCalls === 1
      ? { ok: false, error: "runtime tool call budget exhausted", maxToolCalls: 1 }
      : { ok: true });
    expect(executions).toBe(maxToolCalls ?? 2);
  });

  it.each([false, true, undefined])("uses carryHistory=%s when assembling the lane's model request", async (carryHistory) => {
    const history = [
      { role: "user", content: "synthetic parent question" },
      { role: "assistant", content: "synthetic parent answer" },
    ] as const;
    const provider = new ScriptedProvider([reply("fixture artifact")]);
    const { runtime } = await createLaneFixture({ provider, history });
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher", task: "inspect the fixture", ...(carryHistory !== undefined ? { carryHistory } : {}),
    });
    expect(started.ok).toBe(true);
    await settle(runtime);

    const modelMessages = provider.requests[0]?.filter((message) => message.role !== "system");
    expect(modelMessages).toEqual([
      ...(carryHistory === false ? [] : history),
      expect.objectContaining({ role: "user", content: expect.stringContaining("Task: inspect the fixture") }),
    ]);
    expect(runtime.tasks[0]).toMatchObject({ status: "done", carriedTurns: carryHistory === false ? 0 : 1 });
  });
});
