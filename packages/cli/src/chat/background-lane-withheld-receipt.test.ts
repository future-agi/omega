import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, type ToolResult } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackgroundExecutionRecorder, parseBackgroundExecutionReceipt } from "./background-execution-receipt.js";
import { formatBackgroundArtifact, formatBackgroundTasks } from "./background-tasks.js";
import { callTool, createLaneFixture, readFixtureTool, reply, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";
import { createSavedWorkflowDecisionRegistry, savedWorkflowLaneSpec } from "./saved-workflow-lane.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadSavedWorkflows } from "./saved-workflows.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const DENIED = { name: "schedule_task", ok: false, reason: "inside_background_lane" };

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-lane-refusal-"));
  roots.push(root);
  return root;
}

function scriptedDenial() {
  const provider = new ScriptedProvider([
    callTool("refused", DENIED.name), reply("fixture answer"),
    callTool("refused-after-approval", DENIED.name), reply("fixture finished"),
  ]);
  const called = vi.fn();
  const tools = [readFixtureTool(), { ...readFixtureTool(called), name: DENIED.name }];
  return { provider, called, tools };
}

describe("lane control denial receipts", () => {
  it("classifies a withheld name only on a failed runtime allowlist result", () => {
    const recorder = createBackgroundExecutionRecorder({ availableTools: [], knownTools: [DENIED.name, "read_fixture"] });
    const result = { id: "fixture", name: DENIED.name, ok: false, content: "opaque" } satisfies ToolResult;
    recorder.observe({ ...result, metadata: { runtimeToolDenied: true } });
    recorder.observe({ ...result, name: "read_fixture", metadata: { runtimeToolDenied: true } });
    recorder.observe({ ...result, content: { reason: DENIED.reason } });
    recorder.observe({ ...result, metadata: Object.create({ runtimeToolDenied: true }) });
    recorder.observe({ ...result, ok: true, metadata: { runtimeToolDenied: true } });
    expect(parseBackgroundExecutionReceipt(recorder.snapshot())?.tools).toEqual([
      DENIED,
      { name: "read_fixture", ok: false, reason: "allowlist" },
      { name: DENIED.name, ok: false, reason: "tool-error" },
      { name: DENIED.name, ok: false, reason: "tool-error" },
      { name: DENIED.name, ok: true },
    ]);
  });

  it("reports an artifact-only lane's withheld call without running its tool body", async () => {
    const { provider, called, tools } = scriptedDenial();
    const { runtime, durableTasks } = await createLaneFixture({ provider, tools, workspaceRoot: workspace() });
    const started = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "Inspect fixture." });
    expect(started.ok).toBe(true);
    await settle(runtime);
    expect(called).not.toHaveBeenCalled();
    expect((await durableTasks())[0]?.executionReceipt?.tools).toContainEqual(DENIED);
    expect(formatBackgroundTasks(runtime.tasks, false)).toContain("schedule_task (inside_background_lane)");
    const task = runtime.tasks[0]!;
    expect(formatBackgroundArtifact(task, false)).toContain("schedule_task (inside_background_lane)");
    expect(JSON.parse(formatBackgroundArtifact(task, true)).task.executionReceipt.tools).toContainEqual(DENIED);
  });

  it("observes withheld calls in saved workflow agent steps on launch and after approval", async () => {
    const { provider, called, tools } = scriptedDenial();
    const root = workspace();
    const workflowsDir = path.join(root, ".omega", "workflows");
    mkdirSync(workflowsDir, { recursive: true });
    writeFileSync(path.join(workflowsDir, "fixture.workflow.json"), JSON.stringify({
      id: "fixture", name: "Fixture", entryNodeIds: ["draft"], outputNodeId: "final",
      nodes: [
        { id: "draft", kind: "agent", config: { input: "Draft." } },
        { id: "review", kind: "approval", config: { approvalId: "review", reason: "Review." } },
        { id: "final", kind: "agent", config: { input: "Finish." } },
      ],
      edges: [{ id: "draft-review", source: "draft", target: "review" }, { id: "review-final", source: "review", target: "final" }],
    }));
    const env = { OMEGA_HOME: root, OMEGA_APPROVER: "fixture-approver" };
    // The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow.
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env });
    const { runtime, durableTasks } = await createLaneFixture({ provider, tools, workspaceRoot: root });
    const app = createOmega({ providers: [provider], tools });
    const descriptor = loadSavedWorkflows(root, () => false, { env }).accepted[0]!;
    const decisions = createSavedWorkflowDecisionRegistry();
    expect(await runtime.startExternalLane(savedWorkflowLaneSpec(descriptor, "", {
      workspaceRoot: root, env, io: {}, json: false, getRuntime: () => app.runtime,
      getAgentSpec: () => ({ id: "omega-chat", name: "Chat fixture", instructions: "Fixture steps.", model: provider.id }),
      getTools: () => tools, getSessionId: () => "fixture-session", projectId: "fixture-project", backgroundRuntime: runtime,
    }, decisions))).toEqual({ ok: true, id: "bg-1" });
    const task = runtime.tasks[0]!;
    try {
      await vi.waitFor(() => expect(decisions.parked("bg-1")).toBe(true));
      expect(formatBackgroundArtifact(task, false)).toContain("schedule_task (inside_background_lane)");
    } finally {
      await decisions.resolve("bg-1", { kind: "approval", approved: true, reason: "Fixture approved." });
      await settle(runtime);
    }
    expect(task.status).toBe("done");
    expect(called).not.toHaveBeenCalled();
    expect((await durableTasks())[0]?.workflowRun).toMatchObject({ executionReceipt: { settled: true, tools: [DENIED, DENIED] } });
    expect(JSON.parse(formatBackgroundTasks(runtime.tasks, true)).tasks[0].workflowRun.executionReceipt.tools).toEqual([DENIED, DENIED]);
    expect(JSON.parse(formatBackgroundArtifact(task, true)).task.workflowRun.executionReceipt.tools).toEqual([DENIED, DENIED]);
  });
});
