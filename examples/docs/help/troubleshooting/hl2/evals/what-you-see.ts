// The library "What you see" block of the Evals and releases troubleshooting page: model grading whose
// judge model refuses the key. The vendor's 401 is replayed from a fixture: no key, no network. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> judge-no-key
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  runAgent,
  runModelGradedEval,
  type ModelGradedEvaluatorScorer,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";
import { withReplay } from "../../../../_shared/replay-fetch.ts";

const row: OmegaWeakTaskDatasetRow = {
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  rowId: "refund-window",
  taskInput: "How long do I have to ask for a refund?",
  correction: "Refunds are allowed within 30 days of purchase.",
  fingerprint: "refund-window",
  createdAt: "2026-09-25T00:00:00.000Z",
  capability: "returns",
  judgeKind: "model-graded",
  failedJudge: { kind: "model-graded", reason: "graded against a reference answer" },
  evidenceRefs: [],
  sourceExperienceId: "refund-window"
};

/** A judge agent on a vendor model, as a scorer. */
const judge: ModelGradedEvaluatorScorer = async (expected, actual) => {
  const verdict = await runAgent(
    { name: "Judge", instructions: "Reply SCORE: 1 when the answers agree, else SCORE: 0.", model: "openai:gpt-4o-mini" },
    `Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`
  );
  return Number(/SCORE:\s*([01])/.exec(String(verdict.content))?.[1] ?? 0);
};

export const OUTPUTS = { "returns-desk": { "refund-window": "You can ask within 30 days." } };

/** Grade one answer with the judge while the vendor refuses the key; print what the caller gets. */
export async function main(): Promise<string> {
  try {
    const { result } = await withReplay("openai/unauthorized", () =>
      runModelGradedEval([row], "returns-desk", { outputs: OUTPUTS, scorer: judge })
    );
    return `passRate: ${result.passRate}`;
  } catch (error) {
    return String(error);
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
