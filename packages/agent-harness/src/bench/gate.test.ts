import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunner } from "../agent/contract.js";
import { benchGateFailure } from "./gate.js";
import { runBench } from "./runner.js";
import type { BenchAdapter } from "./types.js";

// Two tasks: "ok" prepares and passes; "broken" crashes in prepare (an infrastructure skip).
const mixedAdapter = {
  id: "mixed",
  title: "Mixed",
  category: "coding",
  requires: [],
  listTasks: async () => [{ id: "ok" }, { id: "broken" }],
  prepare: async (task: { id: string }) => {
    if (task.id === "broken") throw new Error("container failed to start");
    return {
      input: { taskId: task.id, goal: "say ok" },
      score: async () => ({ pass: true, grader: "fixed" }),
      cleanup: async () => {}
    };
  }
} as unknown as BenchAdapter;

const agent: AgentRunner = async (input) => ({
  taskId: input.taskId, status: "completed", output: "ok", turns: 1, toolCalls: 0, toolsUsed: []
}) as never;

describe("benchGateFailure", () => {
  it("fails a run with a skipped task even when enough other attempts passed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-gate-"));
    try {
      const run = await runBench(mixedAdapter, agent, { benchId: "mixed", profileId: "p", model: "echo", outDir: dir });
      expect(run.attempts.map((attempt) => [attempt.taskId, attempt.score.pass])).toEqual([["ok", true]]);
      expect(run.skipped).toEqual([{ taskId: "broken", reason: "prepare failed (infra)" }]);
      expect(benchGateFailure(run, 1)).toBe(
        "1 task(s) skipped for host or infrastructure reasons (broken: prepare failed (infra)); a --min-pass gate needs every task to run"
      );
      expect(benchGateFailure(run, 0)).toContain("1 task(s) skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports too few passes first, and clears a run where every task ran and enough passed", () => {
    const attempt = (pass: boolean) => ({ score: { pass } }) as never;
    expect(benchGateFailure({ attempts: [attempt(true), attempt(false)], skipped: [] }, 2)).toBe("1 passed, below --min-pass 2");
    expect(benchGateFailure({ attempts: [attempt(true)], skipped: [{ taskId: "t", reason: "r" }] }, 2)).toBe("1 passed, below --min-pass 2");
    expect(benchGateFailure({ attempts: [attempt(true), attempt(false)], skipped: [] }, 1)).toBeUndefined();
  });
});
