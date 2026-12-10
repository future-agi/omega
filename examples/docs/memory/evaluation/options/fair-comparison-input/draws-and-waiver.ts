// metricName, ours, theirs, selectionRule, budgetWaiver and notes: what buildFairComparison takes.
// Unequal draw counts are refused unless a complete waiver says who the inequality flatters.
import { buildFairComparison, type ComparisonSide } from "@omega/memory/eval";

/** A side whose every configuration scores the same four questions from two conversations. */
function side(name: string, pool: string, configurations: string[]): ComparisonSide {
  const results = ["q1", "q2", "q3", "q4"].map((questionId, index) => ({
    questionId,
    groupId: index < 2 ? "conv-1" : "conv-2",
    score: index % 2
  }));
  const draws = configurations.map((configurationId) => ({ configurationId, results }));
  return { side: name, pool, draws };
}

export async function main() {
  const ours = side("store", "three fusion weights", ["w1", "w2", "w3"]); // (1)
  const theirs = side("baseline", "its one published default", ["default"]);
  const attempt = (build: () => unknown) => {
    try {
      build();
      return "built";
    } catch (error) {
      return (error as Error).message.split(":")[0]!;
    }
  };
  const refused = attempt(() => buildFairComparison({ metricName: "recall_all@5", ours, theirs }));
  const halfWaiver = { reason: "no other settings exist", declaredBy: "eval team", flatters: " " };
  const incomplete = attempt(() =>
    buildFairComparison({ metricName: "recall_all@5", ours, theirs, budgetWaiver: halfWaiver })
  );
  const comparison = buildFairComparison({
    metricName: "recall_all@5 @ contextK=5", // (2)
    ours,
    theirs,
    budgetWaiver: { // (3)
      reason: "the baseline exposes one setting",
      declaredBy: "eval team",
      flatters: "store: an argmax over three draws against one"
    },
    selectionRule: "leave-one-conversation-out, argmax on the other conversation", // (4)
    notes: ["Both sides read the same 4 questions."] // (5)
  });
  return {
    refused,
    incomplete,
    metricName: comparison.metricName,
    draws: [comparison.ours.draws, comparison.theirs.draws],
    waiver: comparison.budgetWaiver?.flatters,
    selectionRule: comparison.selectionRule,
    notes: comparison.notes
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
