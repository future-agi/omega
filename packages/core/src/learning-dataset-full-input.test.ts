import { describe, expect, it } from "vitest";
import type { EvalRunRecord, WorkflowEvalRunRecord } from "./eval-registry.js";
import type { EvalCaseResult } from "./evals.js";
import {
  createLearningExperiencesFromEvalRunRecord,
  createLearningExperiencesFromWorkflowEvalRunRecord,
  type LearningExperience
} from "./learning.js";
import {
  weakTaskDatasetRowsFromLearningExperiences,
  weakTaskDatasetToJsonl
} from "./learning-dataset.js";

const at = "2026-11-09T00:00:00.000Z";
const totals = { passed: false, score: 0, passedCases: 0, failedCases: 1 };
const failedJudge = {
  id: "answer-seven",
  kind: "output.exact",
  passed: false,
  score: 0,
  weight: 1,
  required: true,
  reason: "Return the number 7."
} as const;

function evalRun(input: EvalCaseResult["input"]): EvalRunRecord {
  return {
    id: "eval-full-input",
    suiteId: "full-input-suite",
    suiteFingerprint: "synthetic-suite",
    agentId: "full-input-agent",
    agentModel: "echo",
    agentFingerprint: "synthetic-agent",
    ...totals,
    traceIds: ["eval-trace"],
    createdAt: at,
    summary: {},
    result: {
      id: "full-input-suite",
      ...totals,
      caseResults: [{
        id: "case-seven",
        input,
        passed: false,
        score: 0,
        runId: "eval-run",
        traceId: "eval-trace",
        output: {
          id: "eval-run",
          agentId: "full-input-agent",
          sessionId: "eval-session",
          content: "6",
          messages: [],
          toolResults: [],
          learningItems: [],
          memoriesWritten: [],
          traceId: "eval-trace"
        },
        judgeSpecs: [{ kind: "output.exact", params: { text: "7" } }],
        judgeResults: [failedJudge],
        traceEvents: []
      }]
    }
  };
}

function workflowRun(input: WorkflowEvalRunRecord["result"]["caseResults"][number]["input"]): WorkflowEvalRunRecord {
  return {
    id: "workflow-full-input",
    suiteId: "full-input-suite",
    suiteFingerprint: "synthetic-suite",
    workflowId: "full-input-workflow",
    workflowFingerprint: "synthetic-workflow",
    agents: [],
    ...totals,
    traceIds: ["workflow-trace"],
    workflowRunIds: ["workflow-run"],
    createdAt: at,
    summary: {},
    result: {
      id: "full-input-suite",
      workflowId: "full-input-workflow",
      ...totals,
      caseResults: [{
        id: "case-seven",
        input,
        passed: false,
        score: 0,
        workflowRunId: "workflow-run",
        traceId: "workflow-trace",
        traceIds: ["workflow-trace"],
        output: {
          id: "workflow-run",
          workflowId: "full-input-workflow",
          traceId: "workflow-trace",
          status: "succeeded",
          startedAt: at,
          endedAt: at,
          supersteps: 1,
          output: "6",
          steps: [],
          checkpoints: []
        },
        judgeSpecs: [{ kind: "output.exact", params: { text: "7" } }],
        judgeResults: [failedJudge],
        traceEvents: []
      }]
    }
  };
}

const sources = [
  { name: "eval", emit: (input: string) => createLearningExperiencesFromEvalRunRecord(evalRun(input)) },
  { name: "workflow eval", emit: (input: string) => createLearningExperiencesFromWorkflowEvalRunRecord(workflowRun(input)) }
];

const textCases = [
  { name: "instructions beyond the display limit", input: "x".repeat(360) + "\nReturn the number 7" },
  { name: "leading, trailing and internal whitespace", input: "  Keep indentation:\n\treturn  7;\n\n  " },
  { name: "an empty original input", input: "" }
];

describe("W4-A08-2 full weak-task inputs", () => {
  describe.each(sources)("$name feedback", ({ emit }) => {
    it.each(textCases)("preserves $name in the row and JSONL export", ({ input }) => {
      const experiences = emit(input);
      const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: at });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.taskInput).toBe(input);
      expect(JSON.parse(weakTaskDatasetToJsonl(rows)).taskInput).toBe(input);
      // Display previews keep their old bounded, normalized shape.
      const compacted = input.replace(/\s+/g, " ").trim();
      expect(experiences[0]!.metadata?.inputPreview).toBe(
        compacted.length > 360 ? `${compacted.slice(0, 360)}...` : compacted
      );
    });

    it("distinguishes tasks that differ only after the display limit", () => {
      const prefix = "x".repeat(360);
      const seven = weakTaskDatasetRowsFromLearningExperiences(emit(`${prefix}\nReturn 7`), { createdAt: at });
      const eight = weakTaskDatasetRowsFromLearningExperiences(emit(`${prefix}\nReturn 8`), { createdAt: at });
      expect(seven[0]!.fingerprint).not.toBe(eight[0]!.fingerprint);
    });
  });

  it("retains all structured workflow input as JSON without rewriting string values", () => {
    const input = { context: "x".repeat(400), instruction: "  Return\n\t7  " };
    const experiences = createLearningExperiencesFromWorkflowEvalRunRecord(workflowRun(input));
    const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: at });
    expect(rows[0]!.taskInput).toBe(JSON.stringify(input));
    expect(JSON.parse(rows[0]!.taskInput)).toEqual(input);
  });

  it("retains complete eval content parts instead of their display preview", () => {
    const input: EvalCaseResult["input"] = [{ type: "text", text: "x".repeat(400) + "\n  Return 7  " }];
    const experiences = createLearningExperiencesFromEvalRunRecord(evalRun(input));
    const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: at });
    expect(rows[0]!.taskInput).toBe(JSON.stringify(input));
  });

  it("keeps the legacy preview and summary fallbacks for older experiences", () => {
    const legacy: LearningExperience = {
      kind: "evaluation",
      outcome: "failed",
      summary: "  Legacy task summary  ",
      correction: "Return 7",
      metadata: {
        inputPreview: "  Legacy display preview  ",
        failedJudges: [failedJudge]
      }
    };
    const convert = (experience: LearningExperience) =>
      weakTaskDatasetRowsFromLearningExperiences([experience], { createdAt: at })[0]!.taskInput;
    expect(convert(legacy)).toBe("Legacy display preview");
    expect(convert({ ...legacy, metadata: { ...legacy.metadata, taskInput: 7 } })).toBe("Legacy display preview");
    expect(convert({ ...legacy, metadata: { failedJudges: [failedJudge] } })).toBe("Legacy task summary");
  });
});
