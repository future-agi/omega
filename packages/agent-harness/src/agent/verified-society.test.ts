// Real (non-mocked) proof of the verified-society engine: runVerifiedTaskTree is a pure orchestrator
// over injected ports, so these tests exercise the REAL certify (a real shell command, real exit
// code) and a stub runner — no need to fake core's own, already-tested tree mechanics.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { AgentRunner, AgentTaskInput, AgentTaskResult } from "./contract.js";
import { runVerifiedSocietyTask } from "./verified-society.js";

function okResult(taskId: string, output: string): AgentTaskResult {
  return {
    taskId,
    status: "completed",
    output,
    turns: 1,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: 0,
    endedAtMs: 1
  };
}

const provider: ModelProvider = { id: "test-provider", supports: ["text"], generate: vi.fn() };

describe("runVerifiedSocietyTask", () => {
  it("verifies (real exit-code pass) a root with no decomposition needed", async () => {
    const runner: AgentRunner = async (task) => okResult(task.taskId, "the answer");
    const task: AgentTaskInput = {
      taskId: "t-pass",
      goal: "produce the answer",
      metadata: { verifyCommand: "true" } // always exits 0 — a real, trivial certificate
    };

    const result = await runVerifiedSocietyTask(task, { runner, provider, maxDepth: 0 });

    expect(result.status).toBe("completed");
    expect(result.output).toBe("the answer");
    expect(result.turns).toBe(1);
  });

  it("FAIL-CLOSED: no verifyCommand + no decompose room ⇒ abandons rather than fabricating a pass", async () => {
    const runner: AgentRunner = async (task) => okResult(task.taskId, "unverifiable claim");
    const task: AgentTaskInput = { taskId: "t-insufficient", goal: "an open-ended goal with no ground truth" };

    const result = await runVerifiedSocietyTask(task, { runner, provider, maxDepth: 0 });

    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect(result.error).toMatch(/insufficient|fail-closed|unverified/i);
  });

  it("DECOMPOSITION path: an unverifiable root decomposes via the model's '- ' lines (ContentPart[] response) and dispatches each subgoal to the runner", async () => {
    const runnerGoals: string[] = [];
    const runner: AgentRunner = async (task) => {
      runnerGoals.push(task.goal);
      return okResult(task.taskId, "attempted");
    };
    // ContentPart[] response — exercises the text-part flattening (JSON.stringify would keep "\n"
    // escaped and the parser would see zero subgoals).
    const decomposingProvider: ModelProvider = {
      id: "decomposing-provider",
      supports: ["text"],
      generate: vi.fn(async () => ({
        content: [{ type: "text" as const, text: "- subgoal alpha\n- subgoal beta" }]
      }))
    };
    // No verifyCommand ⇒ every certify is "insufficient" ⇒ root decomposes (depth 0 < maxDepth 1),
    // children cannot decompose further ⇒ abandoned ⇒ fail-closed root.
    const task: AgentTaskInput = { taskId: "t-decompose", goal: "the root goal" };

    const result = await runVerifiedSocietyTask(task, { runner, provider: decomposingProvider, maxDepth: 1 });

    expect(decomposingProvider.generate).toHaveBeenCalledTimes(1);
    expect(runnerGoals[0]).toContain("the root goal");
    expect(runnerGoals.some((g) => g.includes("subgoal alpha"))).toBe(true);
    expect(runnerGoals.some((g) => g.includes("subgoal beta"))).toBe(true);
    expect(result.status).toBe("failed"); // fail-closed: subgoals ran but nothing could certify
  });

  it("seeds task.seedFiles into the shared workdir before any node runs", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "omega-verified-seed-test-"));
    let seenAtSolveTime = false;
    const runner: AgentRunner = async (task) => {
      seenAtSolveTime = readFileSync(join(workdir, "seeded.txt"), "utf8") === "seed-content";
      return okResult(task.taskId, "done");
    };
    const task: AgentTaskInput = {
      taskId: "t-seed",
      goal: "read the seeded file",
      workdir,
      seedFiles: [{ path: "seeded.txt", contents: "seed-content" }],
      metadata: { verifyCommand: "test -f seeded.txt" }
    };

    const result = await runVerifiedSocietyTask(task, { runner, provider, maxDepth: 0 });

    expect(seenAtSolveTime).toBe(true);
    expect(result.status).toBe("completed");
  });

  it("a genuine fail-then-pass: certify fails on attempt 1 (file missing), passes on attempt 2 after the runner creates it", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "omega-verified-society-test-"));
    let calls = 0;
    const runner: AgentRunner = async (task) => {
      calls += 1;
      if (calls === 2) writeFileSync(join(workdir, "output.txt"), "done");
      return okResult(task.taskId, `attempt ${calls}`);
    };
    const task: AgentTaskInput = {
      taskId: "t-retry",
      goal: "create output.txt",
      workdir,
      metadata: { verifyCommand: "test -f output.txt" }
    };

    const result = await runVerifiedSocietyTask(task, { runner, provider, maxDepth: 0 });

    expect(calls).toBe(2);
    expect(result.status).toBe("completed");
    expect(readFileSync(join(workdir, "output.txt"), "utf8")).toBe("done");
  });
});
