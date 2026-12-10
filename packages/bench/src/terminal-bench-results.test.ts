import { describe, expect, it } from "vitest";
import {
  gateTerminalBenchResultSummary,
  normalizeTerminalBenchResultRecords,
  summarizeTerminalBenchResultRecords
} from "./index.js";

describe("Terminal-Bench result summaries", () => {
  it("summarizes official results objects without retaining raw private fields", () => {
    const summary = summarizeTerminalBenchResultRecords({
      run_id: "official-run",
      integrity_violations: [{ kind: "run-policy" }],
      results: [
        {
          id: "trial-1",
          task_id: "task-a",
          trial_name: "attempt-1",
          instruction: "private task instruction",
          is_resolved: true
        },
        {
          id: "trial-2",
          task_id: "task-a",
          trial_name: "attempt-2",
          instruction: "another private task instruction",
          is_resolved: false,
          integrityViolations: [{ kind: "forbidden-path" }]
        },
        {
          id: "trial-3",
          task_id: "task-b",
          trial_name: "attempt-1",
          result: { resolved: true },
          integrity: { violations: [{ kind: "read-only-harness-write" }] }
        }
      ]
    });

    expect(summary).toMatchObject({
      attempts: 3,
      solvedCount: 2,
      passCount: 2,
      failedCount: 1,
      unknownCount: 0,
      integrityViolations: 3,
      taskIds: ["task-a", "task-b"],
      attemptsByTaskId: { "task-a": 2, "task-b": 1 },
      passedByTaskId: { "task-a": 1, "task-b": 1 }
    });
    expect(summary.passRate).toBeCloseTo(2 / 3);
    expect(summary.records).toEqual([
      {
        index: 0,
        taskId: "task-a",
        attemptId: "attempt-1",
        outcome: "passed",
        passed: true,
        solved: true,
        integrityViolations: 0
      },
      {
        index: 1,
        taskId: "task-a",
        attemptId: "attempt-2",
        outcome: "failed",
        passed: false,
        solved: false,
        integrityViolations: 1
      },
      {
        index: 2,
        taskId: "task-b",
        attemptId: "attempt-1",
        outcome: "passed",
        passed: true,
        solved: true,
        integrityViolations: 1
      }
    ]);
    expect(JSON.stringify(summary)).not.toContain("private task instruction");
    expect(JSON.stringify(summary)).not.toContain("another private task instruction");
  });

  it("normalizes arrays with common pass/fail field variants", () => {
    expect(normalizeTerminalBenchResultRecords([
      { taskId: "task-a", attemptId: "a1", passed: "passed" },
      { taskId: "task-b", attemptId: "b1", success: 0 },
      { taskId: "task-c", attemptId: "c1" }
    ])).toEqual([
      {
        index: 0,
        taskId: "task-a",
        attemptId: "a1",
        outcome: "passed",
        passed: true,
        solved: true,
        integrityViolations: 0
      },
      {
        index: 1,
        taskId: "task-b",
        attemptId: "b1",
        outcome: "failed",
        passed: false,
        solved: false,
        integrityViolations: 0
      },
      {
        index: 2,
        taskId: "task-c",
        attemptId: "c1",
        outcome: "unknown",
        passed: null,
        solved: null,
        integrityViolations: 0
      }
    ]);
  });

  it("gates pass rate and integrity violation count", () => {
    const input = [
      { task_id: "task-a", is_resolved: true },
      { task_id: "task-b", is_resolved: false, integrity_violation: true }
    ];

    expect(gateTerminalBenchResultSummary([{ task_id: "task-a", is_resolved: false }])).toMatchObject({
      passed: true,
      thresholds: {
        minPassRate: 0,
        maxIntegrityViolations: 0
      }
    });

    expect(gateTerminalBenchResultSummary(input, {
      minPassRate: 0.5,
      maxIntegrityViolations: 1
    })).toMatchObject({
      passed: true,
      thresholds: {
        minPassRate: 0.5,
        maxIntegrityViolations: 1
      }
    });

    const failingGate = gateTerminalBenchResultSummary(input, {
      minPassRate: 0.75,
      maxIntegrityViolations: 0
    });
    expect(failingGate.passed).toBe(false);
    expect(failingGate.reasons).toEqual(expect.arrayContaining([
      expect.stringContaining("pass rate"),
      expect.stringContaining("integrity violations")
    ]));
    expect(failingGate.summary).toMatchObject({
      attempts: 2,
      passCount: 1,
      integrityViolations: 1
    });
  });

  it("rejects non-object records and invalid gate thresholds", () => {
    expect(() => summarizeTerminalBenchResultRecords("not-json-results")).toThrow("JSON object or array");
    expect(() => summarizeTerminalBenchResultRecords([null])).toThrow("record at index 0");
    expect(() => gateTerminalBenchResultSummary([], { minPassRate: 1.2 })).toThrow("minPassRate");
    expect(() => gateTerminalBenchResultSummary([], { maxIntegrityViolations: -1 })).toThrow("maxIntegrityViolations");
  });
});
