// runSocietyTask against core's REAL runSociety (society.test.ts mocks it): what happens when the task's
// deadline or a member's deadline fires mid-society. Found by review of e56b89dd6 (2026-10-18).

import { describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { runSocietyTask } from "./society.js";

const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split build and review",
  subtasks: [
    { id: "build", objective: "Implement the parser", role: "implement", dependsOn: [], successCriterion: "parser written" },
    { id: "check", objective: "Review the parser for flaws", role: "review", dependsOn: ["build"], successCriterion: "review done" }
  ]
});

const model = functionModel({
  id: "m",
  respond: (request) => {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    // The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
    return text.includes("You are the planner for a society of agents") ? PLAN : "ok";
  }
});

/** Like the real member runner without a spend budget: it does its work whatever the signal says, then reports canceled if it fired. */
function slowRunner(memberMs: number, seen: { signals: (AbortSignal | undefined)[]; abortedAtEnd: boolean[] }) {
  return async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    seen.signals.push(task.signal);
    await new Promise((resolve) => setTimeout(resolve, memberMs));
    seen.abortedAtEnd.push(task.signal?.aborted === true);
    return {
      taskId: task.taskId,
      status: task.signal?.aborted === true ? "canceled" : "completed",
      output: `done:${task.taskId}`,
      turns: 5,
      toolCalls: 7,
      toolsUsed: ["shell"],
      toolFailures: 0,
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      artifacts: [],
      startedAtMs: 0,
      endedAtMs: 1
    };
  };
}

describe("runSocietyTask with core's real runSociety", () => {
  it("resolves canceled with the members' work when the task's deadline fires mid-society, instead of rejecting", async () => {
    const seen = { signals: [] as (AbortSignal | undefined)[], abortedAtEnd: [] as boolean[] };
    const controller = new AbortController();
    // The first member ends at about 300 ms; the deadline fires while the second is running.
    setTimeout(() => controller.abort(new Error("bench timeout after 450ms")), 450);
    const result = await runSocietyTask(
      { taskId: "t-abort", goal: "Build a parser and review it", signal: controller.signal },
      { runner: slowRunner(300, seen), provider: model, config: {} }
    );
    expect(result.status).toBe("canceled");
    expect(result.error).toMatch(/^society aborted: /);
    expect(seen.signals.length).toBeGreaterThanOrEqual(1);
    // Every member that ran is counted: none of its turns, tool calls or tokens are dropped.
    expect(result.turns).toBe(5 * seen.signals.length);
    expect(result.toolCalls).toBe(7 * seen.signals.length);
    expect(result.usage?.inputTokens).toBe(1000 * seen.signals.length);
    expect((result.transcriptRef as { members: unknown[] }).members).toHaveLength(seen.signals.length);
  });

  it("hands each member core's member signal, so a member deadline reaches the member", async () => {
    const seen = { signals: [] as (AbortSignal | undefined)[], abortedAtEnd: [] as boolean[] };
    // A member deadline shorter than the run clock, set explicitly; the member outlives it.
    const result = await runSocietyTask(
      { taskId: "t-member-deadline", goal: "Build a parser and review it" },
      { runner: slowRunner(600, seen), provider: model, config: { maxWallClockMs: 60_000, perSubtaskMs: 300 } }
    );
    expect(seen.signals[0]).toBeDefined();
    expect(seen.abortedAtEnd[0]).toBe(true);
    // The task itself was never aborted, so this is the society's own outcome, not a cancellation.
    expect(result.error ?? "").not.toMatch(/society aborted/);
  });
});
