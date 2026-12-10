import { describe, expect, it } from "vitest";
import {
  isWorkflowEvalSuiteResultLike,
  parseWorkflowEvalSuiteResultPortable,
  portableWorkflowEvalSuiteResult,
  tryParseWorkflowEvalSuiteResultPortable
} from "./workflow-eval-result-portable.js";
import { summarizeWorkflowEvalSuiteResult } from "./workflow-evals.js";
import type { WorkflowEvalSuiteResult } from "./workflow-evals.js";

const canonical = {
  id: "qa-workflow-eval",
  name: "QA workflow eval",
  workflowId: "qa-agent-workflow",
  passed: true,
  score: 1,
  passedCases: 1,
  failedCases: 0,
  caseResults: [
    {
      id: "case-1",
      input: "release candidate rc-1",
      passed: true,
      score: 1,
      workflowRunId: "workflow_run_1",
      traceId: "trace_1",
      traceIds: ["trace_1"],
      output: {
        id: "workflow_run_1",
        workflowId: "qa-agent-workflow",
        traceId: "trace_1",
        status: "waiting",
        supersteps: 2,
        startedAt: "2026-09-01T00:00:00.000Z",
        endedAt: "2026-09-01T00:00:01.000Z",
        output: "rc-1 accepted",
        steps: [],
        checkpoints: []
      },
      judgeSpecs: [{ id: "j1", kind: "output.contains" }],
      judgeResults: [
        { id: "j1", kind: "output.contains", passed: true, score: 1, weight: 1, required: true, reason: "matched" }
      ],
      traceEvents: []
    }
  ]
} as unknown as WorkflowEvalSuiteResult;

describe("portable workflow eval results", () => {
  it("reads the canonical WorkflowEvalSuiteResult unchanged", () => {
    const parsed = parseWorkflowEvalSuiteResultPortable(portableWorkflowEvalSuiteResult(canonical));

    expect(parsed.id).toBe("qa-workflow-eval");
    expect(parsed.caseResults).toHaveLength(1);
    expect([...parsed.caseResults[0]!.judgeResults]).toHaveLength(1);
  });

  it("reads the display summary emitted by workflow eval --json", () => {
    const summary = summarizeWorkflowEvalSuiteResult(canonical);
    expect(summary.cases).toBeDefined();
    expect(summary.caseResults).toBeUndefined();

    const parsed = parseWorkflowEvalSuiteResultPortable(summary);

    expect(parsed.workflowId).toBe("qa-agent-workflow");
    expect(parsed.caseResults.map((item) => item.id)).toEqual(["case-1"]);
    // `judges` in the summary must arrive as an iterable `judgeResults`.
    expect([...parsed.caseResults[0]!.judgeResults].map((judge) => judge.id)).toEqual(["j1"]);
    expect(parsed.caseResults[0]!.output.status).toBe("waiting");
  });

  it("reads the summary even when wrapped in the CLI response envelope", () => {
    const response = {
      provider: "echo",
      workflow: "approval.workflow.json",
      suite: "omega.workflow.eval.json",
      traceEvents: 20,
      ...summarizeWorkflowEvalSuiteResult(canonical)
    };

    const parsed = parseWorkflowEvalSuiteResultPortable(response);

    expect(parsed.id).toBe("qa-workflow-eval");
    expect([...parsed.caseResults[0]!.judgeResults]).toHaveLength(1);
  });

  it("prefers a canonical result nested under a response envelope", () => {
    const response = {
      ...summarizeWorkflowEvalSuiteResult(canonical),
      result: portableWorkflowEvalSuiteResult(canonical)
    };

    const parsed = parseWorkflowEvalSuiteResultPortable(response);

    expect(parsed.caseResults[0]!.output.steps).toEqual([]);
    expect(parsed.caseResults[0]!.judgeSpecs).toHaveLength(1);
  });

  it("reads run.result and runRecord.result envelopes", () => {
    const portable = portableWorkflowEvalSuiteResult(canonical);

    expect(parseWorkflowEvalSuiteResultPortable({ run: { result: portable } }).id).toBe("qa-workflow-eval");
    expect(parseWorkflowEvalSuiteResultPortable({ runRecord: { result: portable } }).id).toBe("qa-workflow-eval");
  });

  it("names every accepted shape when nothing matches", () => {
    expect(tryParseWorkflowEvalSuiteResultPortable({ nope: 1 })).toBeUndefined();
    expect(isWorkflowEvalSuiteResultLike({ nope: 1 })).toBe(false);
    expect(() => parseWorkflowEvalSuiteResultPortable({ nope: 1 }, "eval.json")).toThrow(/caseResults/);
    expect(() => parseWorkflowEvalSuiteResultPortable({ nope: 1 }, "eval.json")).toThrow(/eval\.json/);
  });

  it("derives pass counts when the summary omits them", () => {
    const parsed = parseWorkflowEvalSuiteResultPortable({
      id: "suite",
      workflowId: "wf",
      cases: [
        { id: "a", passed: true, score: 1, judges: [] },
        { id: "b", passed: false, score: 0, judges: [] }
      ]
    });

    expect(parsed.passedCases).toBe(1);
    expect(parsed.failedCases).toBe(1);
    expect(parsed.passed).toBe(false);
  });
});
