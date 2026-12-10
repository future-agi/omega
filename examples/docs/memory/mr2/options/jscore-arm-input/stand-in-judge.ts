/**
 * A keyless stand-in for the J-score judge model. It answers the labelled validation cases with
 * their labels, and any other prompt by whether the generated answer contains the gold answer. A
 * real run passes a model that calls a vendor instead.
 */
import {
  JUDGE_VALIDATION_CASES,
  RUBRIC_AMBIGUITY_CASES,
  type JudgeModel
} from "@omega/memory/eval";

const labelled = new Map(
  [...JUDGE_VALIDATION_CASES, ...RUBRIC_AMBIGUITY_CASES].map((entry) => [
    `${entry.question}\n${entry.goldAnswer}\n${entry.response}`,
    entry.label
  ])
);

/** The text after the last `<name>:` in the prompt, up to the next section of the template. */
function field(prompt: string, name: string, next: string): string {
  const start = prompt.lastIndexOf(`${name}: `);
  if (start < 0) return "";
  const from = start + name.length + 2;
  const end = prompt.indexOf(`\n${next}`, from);
  return prompt.slice(from, end < 0 ? undefined : end);
}

export const standInJudge: JudgeModel = {
  id: "stand-in-judge",
  complete: async ({ prompt }) => {
    const question = field(prompt, "Question", "Gold answer: ");
    const gold = field(prompt, "Gold answer", "Generated answer: ");
    const answer = field(prompt, "Generated answer", "\nReturn JSON");
    const label =
      labelled.get(`${question}\n${gold}\n${answer}`) ??
      (answer.toLowerCase().includes(gold.toLowerCase()) ? "CORRECT" : "WRONG");
    return JSON.stringify({ reasoning: "Compared with the gold answer.", label });
  }
};
