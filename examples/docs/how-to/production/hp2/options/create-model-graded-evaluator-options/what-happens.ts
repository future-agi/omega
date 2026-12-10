// What each CreateModelGradedEvaluatorOptions field does: two reference rows graded under each
// setting, with no model, printing each row's answer, score and verdict.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  runModelGradedEval,
  type CreateModelGradedEvaluatorOptions,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";

const row = (rowId: string, correction: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, rowId, correction, taskInput: rowId,
  fingerprint: rowId, createdAt: "2026-09-25T00:00:00.000Z", capability: "returns",
  judgeKind: "reference", failedJudge: { kind: "reference", reason: "reference" },
  evidenceRefs: [], sourceExperienceId: rowId
});
const ROWS = [row("window", "Refunds within 30 days."), row("timing", "Five business days.")];

/** Rows the outputProvider was asked for, per case. */
export const provided: string[] = [];
const outputs = { desk: { window: "refunds within 30  days.", timing: "five business days" } };

export const CASES: readonly (readonly [string, CreateModelGradedEvaluatorOptions])[] = [
  ["no options", {}],
  ["outputs", { outputs }],
  ["passThreshold: 0.5", { outputs, passThreshold: 0.5 }],
  ["outputs for window only, outputProvider", {
    outputs: { desk: { window: "Refunds within 30 days." } },
    outputProvider: (item) => {
      provided.push(item.rowId);
      return "Five business days.";
    }
  }],
  ["scorer: 1.4 or NaN", {
    outputs,
    scorer: (_expected, actual) => (actual.includes("30") ? 1.4 : Number.NaN)
  }]
];

export async function main() {
  const lines: string[] = [];
  for (const [label, options] of CASES) {
    provided.length = 0;
    const result = await runModelGradedEval(ROWS, "desk", options);
    lines.push(`${label}: pass rate ${result.passRate}`);
    for (const item of result.rowResults) {
      const answer = JSON.stringify(item.actualOutput);
      lines.push(`  ${item.rowId}: ${answer} ${item.score.toFixed(2)} ${item.passed ? "pass" : "fail"}`);
    }
    if (provided.length > 0) lines.push(`  outputProvider asked for: ${provided.join(", ")}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
