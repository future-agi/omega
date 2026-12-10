// What buildJScoreReport refuses: each field below is checked before a number is built.
import { buildJScoreReport, type JScoreArmInput, type JudgeModel } from "@omega/memory/eval";
import { docsRunInput } from "./report.ts";

export async function main(model: JudgeModel) {
  const input = await docsRunInput(model);
  const first = <T>(items: readonly T[], change: (item: T) => T) =>
    items.map((item, index) => (index === 0 ? change(item) : item));
  const variants: Record<string, JScoreArmInput> = {
    "judgeCallFailures 2": { ...input, judgeCallFailures: 2 }, // (1)
    "an empty verdict": { ...input, graded: first(input.graded, (g) => ({ ...g, rationale: "" })) },
    "an answer missing": { ...input, attempts: input.attempts.slice(1) }, // (2)
    "a cut-off answer": {
      ...input, attempts: first(input.attempts, (a) => ({ ...a, looksTruncated: true })) // (3)
    },
    "an unprefixed extra metric": {
      ...input, extraMetrics: [{ name: "J-score with no memory", value: 0, n: 4 }] // (4)
    },
    "available 6": { ...input, available: 6 } // (5)
  };
  const refusals: Record<string, string> = {};
  for (const [label, variant] of Object.entries(variants)) {
    try {
      buildJScoreReport(variant);
      refusals[label] = "built";
    } catch (error) {
      refusals[label] = (error as Error).message.split(/\. |: \d/)[0]!;
    }
    console.log(`${label}: ${refusals[label]}`);
  }
  return refusals;
}

if (process.argv[1] === import.meta.filename) {
  await main((await import("./stand-in-judge.ts")).standInJudge);
}
