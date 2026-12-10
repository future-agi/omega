// Scoring an experiment's runs with Omega's own workflow evals: one concern. The experiment is a core
// `WorkflowEvalSuite` (one case per dataset row, the evaluators as its judges), validated by core's
// `assertWorkflowEvalSuite`. Each row's stored run is scored by core's `evaluateWorkflowJudge`, the judge
// `WorkflowEvalRunner` and `app.evaluateWorkflow` use, with the same weighted average and pass rule (score
// at least 1 and no required judge failed). Only deterministic judges that read the run are allowed
// (protocol `STUDIO_EXPERIMENT_JUDGE_KINDS`), so a score never depends on a model or a trace. An evaluator that
// declares `usesReference` (output.exact, output.contains) is that judge with the row's reference output, read as
// text (`studioReferenceText`), as its `params.text`: per row, so each row is scored against its own reference.

import {
  assertWorkflowEvalSuite, evaluateWorkflowJudge,
  type AgentSpec, type AgentWorkflow, type AgentWorkflowRunOutput, type WorkflowEvalJudgeResult, type WorkflowEvalJudgeSpec, type WorkflowEvalSuite
} from "@omega/core";
import {
  invalidExperiment, studioEvaluatorUsesReference, studioReferenceText,
  type JsonValue, type StudioDatasetRow, type StudioExperimentEvaluator, type StudioExperimentJudgeScore
} from "@omega/studio-protocol";

/** The pass threshold of a row (core's default `passThreshold`). */
const PASS_THRESHOLD = 1;

export interface StudioRowScore {
  readonly score: number;
  readonly passed: boolean;
  readonly judges: readonly StudioExperimentJudgeScore[];
}

/** The experiment as a core workflow eval suite: 422 naming what core refused. */
export function experimentSuite(id: string, rows: readonly StudioDatasetRow[], evaluators: readonly StudioExperimentEvaluator[]): WorkflowEvalSuite {
  const suite: WorkflowEvalSuite = {
    id, passThreshold: PASS_THRESHOLD, judges: evaluators.map((evaluator) => judgeSpec(evaluator)), cases: rows.map((row) => ({ id: row.id, input: row.input }))
  };
  try { assertWorkflowEvalSuite(suite); }
  catch (error) { throw invalidExperiment("$.evaluators", error instanceof Error ? error.message : String(error)); }
  return suite;
}

/**
 * Checks every evaluator's settings before any row runs: core reads a judge's settings when it scores, so
 * each one scores an empty run here, and a setting core cannot use is a 422 at that evaluator's params.
 */
export function checkEvaluators(evaluators: readonly StudioExperimentEvaluator[], workflow: AgentWorkflow): void {
  evaluators.forEach((evaluator, index) => {
    try { evaluateWorkflowJudge(judgeSpec(evaluator), workflow, EMPTY_RUN, []); }
    catch (error) { throw invalidExperiment(`$.evaluators[${index}].params`, error instanceof Error ? error.message : String(error)); }
  });
}

/**
 * Scores one run with every judge of the suite, or with `judges` when given (a row's own: `rowJudges`), under the
 * suite's pass threshold.
 */
export function scoreRun(
  suite: WorkflowEvalSuite, workflow: AgentWorkflow, run: AgentWorkflowRunOutput, agents: readonly AgentSpec[] = [],
  judges: readonly WorkflowEvalJudgeSpec[] = suite.judges ?? []
): StudioRowScore {
  const results = judges.map((judge) => evaluateWorkflowJudge(judge, workflow, run, [], agents));
  const score = weightedAverage(results);
  const passed = score >= (suite.passThreshold ?? PASS_THRESHOLD) && results.every((result) => !result.required || result.passed);
  return {
    score, passed,
    judges: results.map((result) => ({
      id: result.id, kind: result.kind as StudioExperimentJudgeScore["kind"], score: result.score, passed: result.passed,
      required: result.required, weight: result.weight, reason: result.reason
    }))
  };
}

/** Some evaluator scores against each row's reference output. */
export function usesReference(evaluators: readonly StudioExperimentEvaluator[]): boolean {
  return evaluators.some(studioEvaluatorUsesReference);
}

/** The judges one row is scored by: each evaluator, a reference check holding the row's `reference` as its text. */
export function rowJudges(evaluators: readonly StudioExperimentEvaluator[], reference: JsonValue): WorkflowEvalJudgeSpec[] {
  return evaluators.map((evaluator) => judgeSpec(evaluator, studioReferenceText(reference)));
}

// Core's judge spec: provenance and `usesReference` are Studio's. A reference check with no row (the suite, the
// settings check) holds empty text, which core accepts for both kinds.
function judgeSpec(evaluator: StudioExperimentEvaluator, reference = ""): WorkflowEvalJudgeSpec {
  const { usesReference: _uses, source: _source, ...judge } = evaluator;
  if (!studioEvaluatorUsesReference(evaluator)) return judge as WorkflowEvalJudgeSpec;
  return { ...judge, params: { ...(judge.params ?? {}), text: reference } } as WorkflowEvalJudgeSpec;
}

// As core's WorkflowEvalRunner: the weighted average, the plain average when no judge has weight, 1 with no judges.
function weightedAverage(results: readonly WorkflowEvalJudgeResult[]): number {
  if (results.length === 0) return 1;
  const total = results.reduce((sum, result) => sum + result.weight, 0);
  if (total <= 0) return results.reduce((sum, result) => sum + result.score, 0) / results.length;
  return results.reduce((sum, result) => sum + result.score * result.weight, 0) / total;
}

const EPOCH = new Date(0).toISOString();
const EMPTY_RUN: AgentWorkflowRunOutput = {
  id: "studio-experiment-check", workflowId: "studio-experiment-check", traceId: "studio-experiment-check", status: "succeeded",
  startedAt: EPOCH, endedAt: EPOCH, supersteps: 0, output: null, steps: [], checkpoints: []
};
