// Options of recursivelySelfImprove: how many candidates it may try, when it stops, and how much
// better a candidate must be. The source is a number; each candidate adds 1; fitness is value / 10.
import { recursivelySelfImprove, type RecursiveSelfImproveOptions } from "@omega/core";

export async function main() {
  const lines: string[] = [];
  type Known = { passes: boolean; fitness: number };
  type Case = [start: number, RecursiveSelfImproveOptions, known?: Known];
  const cases: Record<string, Case> = {
    "maxGenerations 3, budget 5": [0, { maxGenerations: 3, budget: 5 }],
    "maxGenerations 5, budget 2": [0, { maxGenerations: 5, budget: 2 }],
    "stopWhenInitialPasses": [6, { maxGenerations: 5, budget: 5, stopWhenInitialPasses: true }],
    "minFitnessDelta 0.15": [0, { maxGenerations: 5, budget: 5, minFitnessDelta: 0.15 }],
    "priorEvaluation given": [0, { maxGenerations: 3, budget: 5 }, { passes: false, fitness: 0 }]
  };
  for (const [label, [start, options, known]] of Object.entries(cases)) {
    let source = String(start);
    let evaluations = 0;
    const result = await recursivelySelfImprove({
      artifact: { readSource: () => source, writeSource: (next) => { source = next; } },
      goal: "a larger number",
      codegen: { improve: async (cur) => ({ source: String(Number(cur) + 1) }) },
      evaluator: {
        evaluate: async (src) => {
          evaluations += 1;
          return { passes: Number(src) >= 1, fitness: Number(src) / 10 };
        }
      },
      consciousness: { memory: [], learnings: [], identity: {}, generation: 0 },
      ...(known !== undefined ? { priorEvaluation: known } : {})
    }, options);
    lines.push(`${label.padEnd(27)} ${result.stoppedReason.padEnd(16)} final ${source}, ` +
      `${evaluations} evaluations, ${result.budgetRemaining} budget left`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
