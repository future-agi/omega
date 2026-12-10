import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ModelProvider } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";
import { formatTaskTreeNodeArtifact, type TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";
import { backgroundTaskFromRecord } from "./background-tasks.js";
import { runSocietyChatTurn } from "../society/society-turn.js";

afterEach(() => vi.useRealTimers());

describe("task-tree society execution diagnostics", () => {
  it("persists completed peer evidence when a member's own deadline cancels another member, without accepting the failed node", async () => {
    vi.useFakeTimers();
    const completed: string[] = [];
    const records: TaskTreeNodeArtifactInput[] = [];
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "diagnostic-fixture", supports: ["text"],
      async generate() {
        providerCalls += 1;
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "inspect", objective: "PRIVATE_OBJECTIVE_A", role: "explore", dependsOn: [], successCriterion: "PRIVATE_CRITERION_A" },
          { id: "review", objective: "PRIVATE_OBJECTIVE_B", role: "review", dependsOn: [], successCriterion: "PRIVATE_CRITERION_B" },
        ] }), usage: { inputTokens: 7, outputTokens: 3 } };
      },
    };
    const autonomy = createChatAutonomyTools({ provider, createSocietyMemberRunner: () => async (input) => {
      if (input.subtaskId === "inspect") { completed.push(input.subtaskId); return "PRIVATE_MEMBER_OUTPUT"; }
      return await new Promise<string>((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true }));
    } });
    autonomy.attachBackgroundRuntime({ getBackgroundTasks: () => [], waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }), startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async (input) => { records.push(input); return { ok: true, taskId: "fixture-task", artifactId: "fixture-artifact", inspectCommand: "/task fixture-task" }; },
    });
    const pending = autonomy.tools.find((tool) => tool.name === "run_task_tree_society")!.execute({
      dispatch: { ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL, planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
        mode: "tree", task: "PRIVATE_ROOT_PROMPT", rationale: "inspect", startedCount: 0,
        nodes: [{ id: "capabilities", title: "Map capability stack", objective: "PRIVATE_NODE_OBJECTIVE", role: "memory_steward", lane: "society",
          dependsOn: [], successCriteria: ["PRIVATE_ROOT_CRITERION"], expectedEvidence: ["observed references"] }] },
      nodeId: "capabilities", depth: 0, roles: ["explore", "review"],
    }, {} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toEqual(["inspect"]);
    // The chat society gives each member 60 s (its perSubtaskMs backstop), well inside the turn's 30-minute total.
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending as JsonObject;
    expect(result).toMatchObject({ ok: false, reason: "node_result_not_deliverable" });
    expect(result.delegateResult).not.toHaveProperty("execution");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: "failed", error: "node_result_not_deliverable" });
    const delegate = records[0]!.result as JsonObject;
    expect(delegate).toMatchObject({ ok: false, deliverable: false });
    expect(delegate.execution).toMatchObject({ protocol: "omega-society-execution-diagnostic/v0", outcome: "failed",
      usage: { inputTokens: providerCalls * 7, outputTokens: providerCalls * 3, scope: "cli-provider-wrapper", billingComplete: false, nestedRuntime: "not-observed" } });
    const diagnostic = delegate.execution as JsonObject;
    const encoded = JSON.stringify(diagnostic);
    expect(encoded).toContain('"subtaskId":"inspect"');
    expect(encoded).toContain('"status":"done"');
    expect(encoded).toContain('"subtaskId":"review"');
    expect(encoded).not.toContain("PRIVATE_");
    expect(formatTaskTreeNodeArtifact(records[0]!)).toContain('"omega-society-execution-diagnostic/v0"');
    const restored = backgroundTaskFromRecord(JSON.parse(JSON.stringify({ id: "fixture-task", target: "society", task: "original",
      status: "failed", startedAt: "2026-09-16T00:00:00Z", carriedTurns: 0, error: "node_result_not_deliverable",
      result: formatTaskTreeNodeArtifact(records[0]!) })));
    expect(restored.status).toBe("failed");
    expect(restored.result).toContain('"omega-society-execution-diagnostic/v0"');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains settled member metadata when the outer deadline interrupts node verification", async () => {
    vi.useFakeTimers();
    let verifying = false;
    let release!: (value: { ok: boolean }) => void;
    const pending = runSocietyChatTurn({ text: "PRIVATE_ROOT_PROMPT", roles: ["explore", "review"], depth: 0,
      provider: { id: "fixture", supports: ["text"], generate: async () => ({ content: JSON.stringify({ mode: "society", subtasks: [
        { id: "inspect", objective: "PRIVATE_OBJECTIVE", role: "explore", dependsOn: [], successCriterion: "evidence" },
        { id: "review", objective: "PRIVATE_REVIEW", role: "review", dependsOn: ["inspect"], successCriterion: "reviewed" },
      ], chainReason: "The review reads the inspected evidence, so it waits for it." }), usage: { inputTokens: 5, outputTokens: 2 } }) },
      workerExecutor: async () => "evidence reviewed PRIVATE_OUTPUT",
      verifyNode: async () => { verifying = true; return await new Promise((resolve) => { release = resolve; }); },
      maxWallClockMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(verifying).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(result.deliverable).toBe(false);
    expect(result.execution).toMatchObject({ outcome: "deadline", nodes: [expect.objectContaining({ phase: "aborted", canonicalResult: "present",
      members: expect.arrayContaining([expect.objectContaining({ subtaskId: "inspect", status: "done" }),
        expect.objectContaining({ subtaskId: "review", status: "done", dependsOn: ["inspect"] })]) })] });
    const saved = JSON.stringify(result.execution);
    expect(saved).not.toContain("PRIVATE_");
    release({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(result.execution)).toBe(saved);
    expect(result.deliverable).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
