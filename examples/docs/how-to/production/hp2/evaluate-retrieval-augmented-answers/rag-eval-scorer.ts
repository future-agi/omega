import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, runModelGradedEval, type OmegaWeakTaskDatasetRow
} from "@omega/core";
import { createContextRecallScorer } from "@omega/core";
import { CONTEXTS, REFERENCE, scriptedJudge } from "./rag-eval.ts";

/** One row per question: `correction` is the reference answer the contexts should cover. */
const row = (rowId: string, correction: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, rowId, taskInput: rowId, correction,
  fingerprint: rowId, createdAt: "2026-11-19T00:00:00.000Z", capability: "rag",
  judgeKind: "model-graded", failedJudge: { kind: "model-graded", reason: "graded against a reference" },
  evidenceRefs: [], sourceExperienceId: rowId
});

export async function main() {
  const scorer = createContextRecallScorer({ // (1)
    contexts: CONTEXTS,
    provider: scriptedJudge([
      '{"statements":["a","b"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0},{"statement":1,"attributed":false,"context":null}]}'
    ])
  });
  const result = await runModelGradedEval([row("refunds", REFERENCE)], "rag-app", {
    outputs: { "rag-app": { refunds: "Refunds take 14 days." } }, // (2)
    scorer
  });
  console.log(`recall ${result.rowResults[0]!.score}, pass rate ${result.passRate}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
