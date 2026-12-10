// What each RunExperimentInput option does: one evaluator, which reads `descriptor.score`, runs under
// each setting, and the script prints the winner and whether a retain proposal was made.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  runExperiment,
  type ExperimentVariant,
  type ExperimentVariantResult,
  type RunExperimentInput
} from "@omega/core";

const v = (id: string, score: number): ExperimentVariant => ({ id, descriptor: { score } });
/** Every call the evaluator got, as `<variant id>: <goal>`. */
export const calls: string[] = [];
const byScore = (variant: ExperimentVariant, goal: string): ExperimentVariantResult => {
  calls.push(`${variant.id}: ${goal}`);
  return { variant, score: Number(variant.descriptor.score), passed: true };
};

type Case = Omit<RunExperimentInput, "goal" | "evaluator">;
export const CASES: readonly (readonly [string, Case])[] = [
  ["baseline current (0.5)", {
    variants: [v("b", 0.75), v("a", 0.25)], baseline: v("current", 0.5)
  }],
  ["no baseline", { variants: [v("a", 0.25)] }],
  ["baselineMargin: 0.25, gain 0.25", {
    variants: [v("b", 0.75)], baseline: v("current", 0.5), baselineMargin: 0.25
  }],
  ["baselineMargin: 0.25, gain 0.5", {
    variants: [v("b", 1)], baseline: v("current", 0.5), baselineMargin: 0.25
  }],
  ["winner below baseline", { variants: [v("b", 0.25)], baseline: v("current", 0.5) }],
  ["a tie", { variants: [v("b", 0.75), v("a", 0.75)], baseline: v("current", 0.5) }],
  ["metadata", {
    variants: [v("b", 0.75)], baseline: v("current", 0.5), metadata: { ticket: "SUP-12" }
  }],
  ["no variants", { variants: [], baseline: v("current", 0.5) }]
];

export async function main() {
  const lines: string[] = [];
  for (const [label, input] of CASES) {
    calls.length = 0;
    const outcome = await runExperiment({ goal: "better answers", evaluator: byScore, ...input });
    lines.push(label);
    if (outcome.blockedReason !== undefined) {
      lines.push(`  blocked: ${outcome.blockedReason}`);
      continue;
    }
    const gain = outcome.winnerScore - outcome.baselineScore;
    lines.push(`  evaluated: ${calls.map((call) => call.split(":")[0]).join(", ")}`);
    lines.push(`  winner ${outcome.winner.id} (${outcome.winnerScore}), gain ${gain}`);
    const proposal = outcome.retainProposal;
    const metadata = JSON.stringify(proposal?.metadata ?? null);
    lines.push(proposal === undefined
      ? "  no proposal"
      : `  proposal: rollbackRef ${proposal.rollbackRef}, metadata ${metadata}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
