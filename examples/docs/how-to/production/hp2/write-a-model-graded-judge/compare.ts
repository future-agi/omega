// "Write a model-graded judge", variation "Baseline against candidate": grade the answers of the model
// you run today and of a candidate on the same rows, with the same judge, and compare pass rates.
import { createModelGradedEvaluator } from "@omega/core";
import { REFERENCES, judge } from "./judge.ts";

export async function compare(answers: { baseline: Record<string, string>; candidate: Record<string, string> }) {
  const evaluate = createModelGradedEvaluator({ outputs: answers, scorer: judge }); // (1)
  const passRate = async (modelId: "baseline" | "candidate") => {
    const rows = Object.values(await evaluate(REFERENCES, modelId)); // (2)
    return rows.filter((row) => row.passed).length / rows.length;
  };
  return { baseline: await passRate("baseline"), candidate: await passRate("candidate") };
}
