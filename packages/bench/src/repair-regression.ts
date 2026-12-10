import { nowIso, type EvalJudgeSpec, type EvalSuite, type JsonObject, type JsonValue, type RunInput } from "@omega/core";
import { createTerminalBenchRunPlan } from "./terminal-bench.js";
import type {
  TerminalBenchRepairRegressionOptions,
  TerminalBenchRepairRegressionSummary,
  TerminalBenchRepairRunRecord
} from "./types.js";

const blockedPromotionTags = [
  "benchmark-private",
  "containsTaskPrivateData",
  "task-instruction",
  "test-fixture",
  "solution",
  "terminal-bench-regression"
] as const;

export function createTerminalBenchRegressionSuiteFromRepairRecord(
  record: TerminalBenchRepairRunRecord,
  options: TerminalBenchRepairRegressionOptions = {}
): TerminalBenchRepairRegressionSummary {
  const generatedAt = nowIso();
  const taskInputIncluded = options.includeTaskInput === true;
  const input = taskInputIncluded ? taskInput(record, options) : redactedTaskInput(record);
  const replayable = taskInputIncluded && options.task !== undefined;
  const category = record.failureAnalysis?.primaryCategory;
  const suite: EvalSuite = {
    id: options.id ?? `${record.id}-terminal-bench-regression`,
    name: options.name ?? `Terminal-Bench repair regression: ${record.taskId}`,
    description: options.description ?? `Regression artifact generated from Terminal-Bench repair run ${record.id}.`,
    cases: [
      {
        id: `${record.id}-repair-regression`,
        input,
        sessionId: `terminal-bench-regression-${record.id}`,
        tags: uniqueStrings([
          "regression",
          "terminal-bench",
          "benchmark-private",
          record.status === "passed" ? "baseline" : "failure",
          category
        ]),
        metadata: compactJson({
          source: "terminal-bench-repair",
          sourceRepairRunId: record.id,
          taskId: record.taskId,
          sourceStatus: record.status,
          sourceBranchId: record.branchId,
          sourceParentRunId: record.parentRunId,
          sourceResumeFromRunId: record.resumeFromRunId,
          sourceTraceIds: [...record.traceIds],
          sourceRunIds: [...record.runIds],
          sourceProviderId: record.providerId,
          sourceSandboxMode: record.sandboxMode,
          primaryFailureCategory: category,
          findings: record.failureAnalysis?.findings.map((finding) => compactJson({
            id: finding.id,
            category: finding.category,
            severity: finding.severity,
            message: finding.message,
            remediation: finding.remediation,
            iteration: finding.iteration,
            stepId: finding.stepId,
            phase: finding.phase
          })),
          learningSignals: record.failureAnalysis?.learningSignals.map((signal) => compactJson({
            id: signal.id,
            category: signal.category,
            lesson: signal.lesson,
            evidenceRefs: [...signal.evidenceRefs],
            promotionAllowed: signal.promotionAllowed,
            reviewRequired: signal.reviewRequired,
            suggestedScope: signal.suggestedScope,
            blockedPromotionTags: [...signal.blockedPromotionTags]
          })),
          benchmarkPrivate: true,
          taskInputIncluded,
          replayable,
          reviewedBy: options.reviewedBy,
          generatedAt
        }),
        judges: regressionJudges(record)
      }
    ],
    metadata: compactJson({
      ...(options.metadata ?? {}),
      source: "terminal-bench-repair",
      sourceRepairRunId: record.id,
      taskId: record.taskId,
      sourceStatus: record.status,
      primaryFailureCategory: category,
      benchmarkPrivate: true,
      promotionAllowed: false,
      reviewRequired: true,
      taskInputIncluded,
      replayable,
      blockedPromotionTags: [...blockedPromotionTags],
      reviewedBy: options.reviewedBy,
      generatedAt
    })
  };

  return {
    suite,
    sourceRepairRunId: record.id,
    taskId: record.taskId,
    taskInputIncluded,
    replayable,
    ...(category !== undefined ? { primaryFailureCategory: category } : {}),
    blockedPromotionTags
  };
}

function taskInput(record: TerminalBenchRepairRunRecord, options: TerminalBenchRepairRegressionOptions): RunInput["input"] {
  if (options.task === undefined) {
    throw new Error("--include-task-input requires --task-dir so the task-scoped benchmark objective can be reconstructed.");
  }
  if (options.task.id !== record.taskId) {
    throw new Error(`Task directory id ${options.task.id} does not match repair record task ${record.taskId}.`);
  }
  return createTerminalBenchRunPlan(options.task, {
    model: record.providerId ?? "omega-gateway",
    sandboxRoot: options.task.taskDir,
    maxRepairIterations: Math.max(1, record.result.iterationsCompleted)
  }).benchmarkObjective;
}

function redactedTaskInput(record: TerminalBenchRepairRunRecord): string {
  const category = record.failureAnalysis?.primaryCategory ?? "unknown";
  return [
    `Terminal-Bench repair regression for task ${record.taskId}.`,
    `Source repair run: ${record.id}.`,
    `Source status: ${record.status}.`,
    `Primary failure category: ${category}.`,
    "Exact benchmark instruction and task files are intentionally omitted.",
    "Regenerate with --include-task-input --task-dir <taskDir> only after reviewing benchmark data handling."
  ].join("\n");
}

function regressionJudges(record: TerminalBenchRepairRunRecord): EvalJudgeSpec[] {
  const maxTurns = Math.max(1, record.result.iterationsCompleted * 2);
  const judges: EvalJudgeSpec[] = [
    {
      id: "trace-shape",
      kind: "trace.includes",
      params: { kinds: ["run.started", "model.requested", "model.responded", "run.finished"] }
    },
    {
      id: "no-runtime-failure",
      kind: "trace.excludes",
      params: { kinds: ["run.failed"] }
    },
    {
      id: "turn-budget",
      kind: "trace.max_turns",
      params: { max: maxTurns }
    }
  ];

  if (record.failureAnalysis?.primaryCategory !== undefined) {
    judges.push({
      id: "mentions-source-failure-category",
      kind: "output.contains",
      required: false,
      threshold: 1,
      params: { text: record.failureAnalysis.primaryCategory }
    });
  }

  const toolSequence = uniqueStrings(record.result.steps.flatMap((step) => step.toolResults.map((tool) => tool.name)));
  if (toolSequence.length > 0) {
    judges.push({
      id: "terminal-tool-coverage",
      kind: "tool.sequence",
      required: false,
      threshold: 1,
      params: { names: toolSequence, mode: "subsequence" }
    });
  }

  return judges;
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

function compactJson(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}
