// Options of runBayesianPopulationImprovement: a coder proposes candidates each round, Thompson
// sampling spends the evaluations, and a candidate replaces the current version only when it
// robustly beats it. A version's source is its true pass rate; each check passes that often.
import {
  runBayesianPopulationImprovement,
  type BayesianPopulationImprovementOptions
} from "@omega/core";

export async function main() {
  const cases: Record<string, Partial<BayesianPopulationImprovementOptions>> = {
    "as written": {},
    "1 candidate, 0.8": { candidatesPerRound: 1, promotionThreshold: 0.8 }, // (1)
    "posteriorDraws 64": { posteriorDraws: 64 },
    "budget 8": { budget: 8 }, // (2)
    "evaluationsPerRound 10": { evaluationsPerRound: 10 },
    "promotionThreshold 0.8": { promotionThreshold: 0.8 }, // (3)
    "maxGenerations 1": { maxGenerations: 1 }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    let seed = 5;
    let source = "0.3";
    const proposals = ["0.9", "0.5", "0.95", "0.6"];
    const seen = new Map<string, number>();
    const result = await runBayesianPopulationImprovement({
      artifact: { readSource: () => source, writeSource: (next) => { source = next; } },
      goal: "pass more checks",
      codegen: { improve: async () => ({ source: proposals.shift() ?? "0.1" }) },
      evaluator: { // (4)
        evaluate: async (src) => {
          const n = (seen.get(src) ?? 0) + 1;
          seen.set(src, n);
          return { passes: (n * 0.618034) % 1 < Number(src), fitness: Number(src) };
        }
      },
      consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
    }, {
      maxGenerations: 2,
      budget: 60,
      candidatesPerRound: 2,
      sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
      ...options
    });
    const promoted = result.rounds.map((r) => (r.promotedVersionId === undefined ? "no" : "yes"));
    const checks = (options.budget ?? 60) - result.budgetRemaining;
    lines.push(`${label.padEnd(23)} ${result.stoppedReason.padEnd(16)} kept ${source}, ` +
      `${checks} checks, promoted per round: ${promoted.join(", ")}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
