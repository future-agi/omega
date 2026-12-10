// "Write a model-graded judge": grade an agent's answers against reference answers with a judge
// agent, and compare with the default word-overlap scorer.
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  agent,
  runAgent,
  runModelGradedEval,
  type ModelGradedEvaluatorScorer,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";

/** A question and its reference answer, in the row type runModelGradedEval takes. */
const reference = (rowId: string, question: string, answer: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  rowId,
  taskInput: question,
  correction: answer, // (1)
  fingerprint: rowId,
  createdAt: "2026-09-25T00:00:00.000Z",
  capability: "returns",
  judgeKind: "model-graded",
  failedJudge: { kind: "model-graded", reason: "graded against a reference answer" },
  evidenceRefs: [],
  sourceExperienceId: rowId
});

export const REFERENCES = [
  reference("refund-window", "How long do I have to ask for a refund?",
    "Refunds are allowed within 30 days of purchase."),
  reference("refund-timing", "When will I see the money?",
    "The refund reaches your original payment method within 5 business days."),
  reference("damaged", "My blender arrived cracked.",
    "Send a photo of the damage and we will ship a replacement.")
];

export const RUBRIC =
  "You grade a support answer against a reference answer. Judge meaning, not wording. " +
  "Score 1 when the answer states every fact in the reference and contradicts none, " +
  "0.5 when it states some of them, and 0 otherwise. Reply with one line: SCORE: <number>.";

export const judge: ModelGradedEvaluatorScorer = async (expected, actual) => {
  const verdict = await runAgent(
    { name: "Judge", instructions: RUBRIC, model: "openai:gpt-4o-mini" },
    `Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`
  );
  const match = /SCORE:\s*([01](?:\.\d+)?)/.exec(String(verdict.content));
  return match ? Number(match[1]) : Number.NaN; // (1)
};

export const desk = agent({
  name: "Returns desk",
  instructions: "Answer questions about returns and refunds in one or two sentences.",
  model: "openai:gpt-4o-mini"
});

export async function main() {
  const judged = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputProvider: async (row) => String((await runAgent(desk, row.taskInput)).content), // (1)
    scorer: judge, // (2)
    passThreshold: 0.8 // (3)
  });
  const answers = Object.fromEntries(judged.rowResults.map((row) => [row.rowId, row.actualOutput]));
  const overlap = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputs: { "returns-desk": answers } // (4)
  });
  judged.rowResults.forEach((row, index) => {
    const words = overlap.rowResults[index]!;
    const verdict = (passed: boolean) => (passed ? "pass" : "fail");
    console.log(`${row.rowId}: judge ${row.score} ${verdict(row.passed)}, ` +
      `word overlap ${words.score.toFixed(2)} ${verdict(words.passed)}`);
  });
  const rate = (result: typeof judged) => result.passRate.toFixed(2);
  console.log(`pass rate: judge ${rate(judged)}, word overlap ${rate(overlap)}`);
  return { judged, overlap };
}

if (process.argv[1] === import.meta.filename) await main();
