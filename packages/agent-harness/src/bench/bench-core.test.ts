// Bench-core tests: runner semantics (timeout, grading authority, infra fencing), normalize honesty
// (graded outcome over agent claim), failure classification, and the scorecard round-trip.

import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { AgentRunner, AgentTaskResult } from "../agent/contract.js";
import { buildFailureReport, classifyAttempt, parseTraceJsonl } from "./failure-patterns.js";
import { normalizeAttempt } from "./normalize.js";
import { runBench } from "./runner.js";
import { scoreRun } from "./score.js";
import type { AttemptRecord, BenchAdapter, BenchRunResult, TaskScore } from "./types.js";

function fakeResult(overrides: Partial<AgentTaskResult> = {}): AgentTaskResult {
  return {
    taskId: "t1",
    status: "completed",
    output: "answer",
    turns: 3,
    toolCalls: 2,
    toolsUsed: ["shell"],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: 1_000,
    endedAtMs: 61_000,
    ...overrides
  };
}

function fakeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    runId: "r1",
    benchId: "smoke",
    category: "smoke",
    taskId: "t1",
    trialIndex: 0,
    profileId: "lean",
    model: "echo",
    goal: "do the thing",
    result: fakeResult(),
    score: { pass: true, grader: "test" },
    ...overrides
  };
}

function fakeAdapter(score: (result: AgentTaskResult) => TaskScore): BenchAdapter {
  return {
    id: "fake",
    title: "Fake",
    category: "smoke",
    requires: [],
    async listTasks() {
      return [{ id: "t1" }];
    },
    async prepare(task, ctx) {
      return {
        input: { taskId: task.id, goal: "do the thing", workdir: ctx.workdirRoot },
        async score(result) {
          return score(result);
        }
      };
    }
  };
}

describe("runner", () => {
  it("runs tasks × trials, grades via the adapter, and persists attempts.jsonl", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const agent: AgentRunner = async (task) => fakeResult({ taskId: task.taskId });
    const run = await runBench(fakeAdapter((r) => ({ pass: r.status === "completed", grader: "status" })), agent, {
      benchId: "fake",
      profileId: "lean",
      model: "echo",
      trials: 3,
      outDir
    });
    expect(run.attempts).toHaveLength(3);
    expect(run.attempts.every((a) => a.score.pass)).toBe(true);
    const lines = readFileSync(join(outDir, "attempts.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    // transcriptRef must never reach disk
    expect(lines[0]).not.toContain("transcriptRef");
    expect(existsSync(join(outDir, "run.json"))).toBe(true);
  });

  it("aborts an over-time attempt via the signal and still grades it", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const agent: AgentRunner = async (task) =>
      new Promise((resolveResult) => {
        task.signal?.addEventListener("abort", () =>
          resolveResult(fakeResult({ taskId: task.taskId, status: "canceled", output: "", error: "aborted" }))
        );
      });
    const run = await runBench(
      fakeAdapter((r) => ({ pass: false, grader: "status", reason: `agent ${r.status}` })),
      agent,
      { benchId: "fake", profileId: "lean", model: "echo", timeoutMs: 50, outDir }
    );
    expect(run.attempts[0]!.result.status).toBe("canceled");
    expect(run.attempts[0]!.score.pass).toBe(false);
  });

  it("records missing host requirements as skips, never failures", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const adapter: BenchAdapter = { ...fakeAdapter(() => ({ pass: true, grader: "x" })), requires: ["docker"] };
    const run = await runBench(adapter, async () => fakeResult(), { benchId: "fake", profileId: "lean", model: "echo", outDir }, {
      checkRequirement: async () => false
    });
    expect(run.attempts).toHaveLength(0);
    expect(run.skipped).toHaveLength(1);
    expect(run.skipped[0]!.reason).toContain("docker");
  });

  it("turns a grader crash into an honest fail, not a pass or a throw", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const run = await runBench(
      fakeAdapter(() => {
        throw new Error("grader exploded");
      }),
      async (task) => fakeResult({ taskId: task.taskId }),
      { benchId: "fake", profileId: "lean", model: "echo", outDir }
    );
    expect(run.attempts[0]!.score.pass).toBe(false);
    expect(run.attempts[0]!.score.grader).toBe("grader-error");
  });

  it("writes the run's society onto every attempt record, in attempts.jsonl and run.json; a run that states none, none", async () => {
    const society = {
      mechanism: "harness-orchestrated/v1",
      mode: "flat",
      maxPeerRounds: 1,
      maxConcurrentSubtasks: 3,
      maxConcurrentSubtasksSource: "profile"
    } as const;
    const adapter = fakeAdapter(() => ({ pass: true, grader: "x" }));
    const agent: AgentRunner = async (task) => fakeResult({ taskId: task.taskId });
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const run = await runBench(adapter, agent, { benchId: "fake", profileId: "society", model: "echo", trials: 2, outDir, society });
    expect(run.attempts.map((attempt) => attempt.society)).toEqual([society, society]);
    const lines = readFileSync(join(outDir, "attempts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as AttemptRecord);
    expect(lines.map((line) => line.society)).toEqual([society, society]);
    const saved = JSON.parse(readFileSync(join(outDir, "run.json"), "utf8")) as BenchRunResult;
    expect(saved.config.society).toEqual(society);
    expect(saved.attempts.map((attempt) => attempt.society)).toEqual([society, society]);

    const plainDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const plain = await runBench(adapter, agent, { benchId: "fake", profileId: "lean", model: "echo", outDir: plainDir });
    expect(plain.attempts[0]).not.toHaveProperty("society");
    expect(readFileSync(join(plainDir, "attempts.jsonl"), "utf8")).not.toContain('"society"');
  });
});

describe("normalize", () => {
  it("records each independent attempt as a canonical one-node task tree", () => {
    const record = normalizeAttempt(fakeAttempt({ runId: "run-7", taskId: "task-3", trialIndex: 2 }));
    const taskId = "run-7/task-3/t2";
    expect(record!.task.id).toBe(taskId);
    expect(record!.task.lineage).toEqual({
      protocol: "omega-managed-task-lineage/v1",
      treeId: taskId,
      rootTaskId: taskId,
      nodeId: taskId,
      kind: "root",
      depth: 0,
      dependencies: []
    });
    expect(record!.task.lineage.parentTaskId).toBeUndefined();
  });

  it("scores the GRADED outcome, not the agent's claim", () => {
    const record = normalizeAttempt(
      fakeAttempt({ result: fakeResult({ status: "completed" }), score: { pass: false, grader: "verify", reason: "wrong output" } })
    );
    expect(record!.task.status).toBe("failed");
    expect(record!.task.result?.failureReason).toBe("wrong output");
    expect(record!.task.metadata?.["agentStatus"]).toBe("completed");
  });

  it("stamps budget_exhausted as the failureCode and keeps honest empties", () => {
    const record = normalizeAttempt(
      fakeAttempt({ result: fakeResult({ status: "budget_exhausted", output: "" }), score: { pass: false, grader: "verify" } })
    );
    expect(record!.task.result?.failureCode).toBe("budget_exhausted");
    expect(record!.task.stepResults).toHaveLength(0);
    expect(record!.task.approvals).toHaveLength(0);
    expect(record!.task.metadata?.["costUsdKnown"]).toBe(false);
  });

  it("drops infra-skipped attempts entirely", () => {
    expect(normalizeAttempt(fakeAttempt({ infra: { skipped: true, reason: "no docker" } }))).toBeUndefined();
  });
});

describe("failure classification", () => {
  it("classifies the taxonomy from result evidence", () => {
    const cases: readonly [Partial<AttemptRecord>, string][] = [
      [{ result: fakeResult({ status: "canceled", error: "bench timeout after 50ms" }), score: { pass: false, grader: "g" } }, "timeout"],
      [{ result: fakeResult({ status: "budget_exhausted" }), score: { pass: false, grader: "g" } }, "budget_exhausted"],
      [{ result: fakeResult({ toolFailures: 4 }), score: { pass: false, grader: "g" } }, "tool_error_cascade"],
      [{ result: fakeResult({ toolCalls: 9, toolsUsed: ["shell"] }), score: { pass: false, grader: "g" } }, "loop_stall"],
      [{ result: fakeResult({ toolCalls: 0, turns: 1 }), score: { pass: false, grader: "g" } }, "gave_up_early"],
      [{ result: fakeResult(), score: { pass: false, grader: "g", reason: "expected 42 got 41" } }, "wrong_answer"],
      [{ result: fakeResult({ status: "failed", turns: 0, error: "boom" }), score: { pass: false, grader: "g" } }, "agent_crash"],
      [{ score: { pass: false, grader: "grader-error", reason: "x" } }, "grader_error"]
    ];
    for (const [overrides, expected] of cases) {
      expect(classifyAttempt(fakeAttempt(overrides))?.category, expected).toBe(expected);
    }
    expect(classifyAttempt(fakeAttempt())).toBeUndefined(); // passes are not failures
  });

  it("uses trace events (rot, fresh starts, spend blocks) when present", () => {
    const failed = fakeAttempt({ score: { pass: false, grader: "g" } });
    expect(classifyAttempt(failed, [{ kind: "context.rot.detected" }])?.category).toBe("context_rot");
    expect(classifyAttempt(failed, [{ kind: "context.fresh_start" }])?.category).toBe("loop_stall");
    const budget = fakeAttempt({ result: fakeResult({ status: "budget_exhausted" }), score: { pass: false, grader: "g" } });
    expect(classifyAttempt(budget, [{ kind: "model.spend_budget.blocked" }])?.suspects).toContain("governance");
  });

  it("ranks components by attributed mass and excludes infra", () => {
    const report = buildFailureReport([
      fakeAttempt({ taskId: "a", score: { pass: false, grader: "g", reason: "wrong" } }),
      fakeAttempt({ taskId: "b", score: { pass: false, grader: "g", reason: "wrong" } }),
      fakeAttempt({ taskId: "c", result: fakeResult({ status: "failed", turns: 0, error: "boom" }), score: { pass: false, grader: "g" } }),
      fakeAttempt({ taskId: "d" })
    ]);
    expect(report.failures).toBe(3);
    expect(report.excluded).toBe(1);
    expect(report.componentRanking[0]!.component).toBe("adversarial-verify");
    expect(report.componentRanking.map((c) => c.component)).not.toContain("infra");
  });

  it("parses trace JSONL tolerantly", () => {
    const events = parseTraceJsonl('{"kind":"tool.finished","data":{"ok":false}}\nnot json\n{"kind":"context.fresh_start"}\n');
    expect(events).toHaveLength(2);
    expect(events[0]!.kind).toBe("tool.finished");
  });
});

describe("scoreRun", () => {
  it("produces the @omega/bench scorecard + rollup from a run", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bench-core-"));
    const agent: AgentRunner = async (task) => fakeResult({ taskId: task.taskId });
    const run = await runBench(fakeAdapter(() => ({ pass: true, grader: "x" })), agent, {
      benchId: "fake",
      profileId: "lean",
      model: "echo",
      trials: 2,
      outDir
    });
    const scored = await scoreRun(run);
    expect(scored.scorecard.version).toBe("omega-work-agent-eval/v1");
    expect(scored.scorecard.reliability?.passHatK["1"]).toBe(1);
    expect(scored.rollup.passRate).toBe(1);
    expect(scored.rollup.costUsdKnown).toBe(false);
    expect(scored.rollup.totalCostUsd).toBeNull();
  });
});
