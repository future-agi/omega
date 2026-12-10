// Phase 12D — the suite runner: assemble a versioned {@link WorkAgentEvalScorecard} from the records.
//
// Deterministic by construction (the only non-sync piece is the artifact-quality scorer, which is
// deterministic by default). Every metric is nullable: a metric with no basis in the records is a
// literal `null`, so the scorecard never dresses "no data" up as a zero.

import type { ModelGradedEvaluatorScorer } from "@omega/core";
import { approvalBurden, costPerTask, extractRegressions, reliabilityPassHatK, timeToCompletion } from "./metrics.js";
import { evaluateArtifactQuality } from "./artifact-quality.js";
import { WORK_AGENT_EVAL_SCORECARD_VERSION, type WorkAgentEvalScorecard, type WorkTaskRecord } from "./types.js";

export interface RunWorkAgentEvalOptions {
  /**
   * The artifact-quality scorer. Defaults to the deterministic structural scorer (modelless); a
   * model-backed grader (core's model-graded evaluator, or any conforming scorer) plugs in here.
   */
  readonly artifactQualityScorer?: ModelGradedEvaluatorScorer;
}

/**
 * Run the full offline work-agent eval suite over the provided records and return the scorecard
 * (`omega-work-agent-eval/v1`). Runs modelless by default. An empty record set yields a well-formed
 * scorecard whose metrics are all `null` and whose regression list is empty.
 */
export async function runWorkAgentEvalSuite(
  records: readonly WorkTaskRecord[],
  options: RunWorkAgentEvalOptions = {}
): Promise<WorkAgentEvalScorecard> {
  const taskSpecs = new Set(records.map((r) => r.taskSpecId)).size;
  return {
    version: WORK_AGENT_EVAL_SCORECARD_VERSION,
    records: records.length,
    taskSpecs,
    timeToCompletion: timeToCompletion(records),
    approvalBurden: approvalBurden(records),
    costPerTask: costPerTask(records),
    reliability: reliabilityPassHatK(records),
    artifactQuality: records.length === 0 ? null : await evaluateArtifactQuality(records, options.artifactQualityScorer),
    regressions: extractRegressions(records)
  };
}
