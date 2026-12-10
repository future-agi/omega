// "Write a model-graded judge", variation "Keep the reasoning": the judge replies in JSON that is
// checked against a schema, so its score is a number from 0 to 1 and its reasoning is kept.
import {
  agent,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  runModelGradedEval,
  type ModelGradedEvaluatorScorer
} from "@omega/core";
import { REFERENCES } from "./judge.ts";

export interface Verdict {
  score: number;
  reasoning: string;
}

export const verdictOutput = jsonObjectOutput<Verdict>(
  { score: { type: "number", minimum: 0, maximum: 1 }, reasoning: "string" },
  { parse: (json) => json as unknown as Verdict }
);

export const JSON_RUBRIC =
  "You grade a support answer against a reference answer. Judge meaning, not wording. " +
  "Score 1 when the answer states every fact in the reference and contradicts none, " +
  "0.5 when it states some of them, and 0 otherwise. Give your reasoning in one sentence.";

const REJECTED = /^Structured output (failed validation|expected JSON)/;

export function createStructuredJudge() {
  const judge = agent({
    name: "Judge",
    instructions: JSON_RUBRIC,
    model: "openai:gpt-4o-mini",
    output: verdictOutput // (1)
  });
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")], agents: [judge] });
  const reasons: string[] = []; // (2)
  const scorer: ModelGradedEvaluatorScorer = async (expected, actual) => {
    try {
      const { value } = await app.runJson<Verdict>(`Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`);
      reasons.push(value.reasoning);
      return value.score;
    } catch (error) {
      const message = (error as Error).message;
      if (!REJECTED.test(message)) throw error; // (3)
      reasons.push(`unreadable verdict: ${message}`);
      return Number.NaN;
    }
  };
  return { scorer, reasons };
}

/** Grade answers you already have, keyed by row id, and print each score with its reasoning. */
export async function main(answers: Record<string, string>) {
  const judge = createStructuredJudge();
  const result = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputs: { "returns-desk": answers },
    scorer: judge.scorer
  });
  result.rowResults.forEach((row, index) => {
    console.log(`${row.rowId}: ${row.score} ${row.passed ? "pass" : "fail"} (${judge.reasons[index]})`);
  });
  return { result, reasons: judge.reasons };
}
