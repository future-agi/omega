// The learning loop, smallest example: five failed eval cases go in, one gated adaptation comes
// out. The loop curates them into a cohort, splits off held-out rows, trains a candidate on the
// rest, scores both models on the held-out rows and promotes only on a net win with no regression.
import {
  agent,
  createOmegaSelfLearningLoopEchoEvaluator,
  runOmegaSelfLearningLoop,
  type LearningExperience
} from "@omega/core";

/** One failed eval case as a learning experience: what was asked, what should have been said. */
export function failedCase(question: string, expected: string): LearningExperience {
  return {
    kind: "evaluation",
    summary: `Eval shipping failed: ${question}`,
    outcome: "failed",
    correction: `Answer "${expected}".`, // (1)
    source: "eval_run",
    metadata: {
      suiteId: "shipping", // (2)
      inputPreview: question,
      failedJudges: [{ kind: "output.contains", reason: `missing "${expected}"` }] // (3)
    }
  };
}

export async function main() {
  const experiences = [
    failedCase("How fast is standard shipping?", "2 business days"),
    failedCase("When will my parcel arrive?", "2 business days"),
    failedCase("Do you ship on weekends?", "no weekend shipping"),
    failedCase("Can I track my parcel?", "tracking link in your email"),
    failedCase("Do you ship abroad?", "EU only")
  ];
  const evaluate = createOmegaSelfLearningLoopEchoEvaluator("gpt-4o-mini"); // (6)
  const passRate = new Map<string, number>(); // held-out pass rate per model, read back below
  const gatePolicy = { maxRegressions: 0, minNetImprovement: 1 }; // the defaults, made explicit
  const receipt = await runOmegaSelfLearningLoop({
    experiences,
    baseModel: "gpt-4o-mini", // (4)
    policy: { minRowsPerCapability: 5, minTotalRows: 5 }, // (5)
    holdoutRatio: 0.4,
    gate: gatePolicy,
    deps: {
      evaluate: async (rows, model) => {
        const results = await evaluate(rows, model);
        passRate.set(model, Object.values(results).filter((r) => r.passed).length / rows.length);
        return results;
      }
    },
    rowOptions: { createdAt: "2026-09-27T09:00:00.000Z" },
    at: "2026-09-27T09:00:00.000Z"
  });

  const { provenance, gate } = receipt;
  const dryRun = "dry run: echo trainer, no model"; // the echo trainer and evaluator call no model
  console.log(dryRun);
  console.log(`${receipt.stage} / ${receipt.outcome}, mode ${receipt.selectedAdaptationMode}`);
  const { trainRowIds, holdoutRowIds } = provenance;
  console.log(`train ${trainRowIds.length}, held out ${holdoutRowIds.length}`);
  console.log(`held-out: ${gate?.improved.length} improved, ${gate?.regressed.length} regressed`);
  console.log(`trained by ${receipt.trainerResult?.trainerId}`);
  console.log(`rollback to ${provenance.rollbackModelId}`);

  const capability = receipt.readiness.readyCapabilities.join(", ");
  const rate = (model?: string) => (passRate.get(model ?? "") ?? 0).toFixed(2);
  const rates = `${rate(receipt.baseModel)} -> ${rate(receipt.candidateModelId)}`;
  const passed = gate?.decision === "promote";
  console.log(passed
    ? `improved: ${capability} held-out pass rate ${rates} (${gate?.comparedTasks} rows) (${dryRun})`
    : `improved: none, ${capability} held-out pass rate ${rates} (${gate?.comparedTasks} rows), refused (${dryRun})`);
  const regressions = gate?.regressed.length ?? 0;
  const net = gate?.netImprovement ?? 0;
  const { maxRegressions, minNetImprovement } = gatePolicy;
  console.log(`gate: held-out promotion gate ${passed ? "pass" : "refuse"} (regressions ${regressions} ` +
    `${regressions <= maxRegressions ? "<=" : ">"} maxRegressions ${maxRegressions}, net ` +
    `${net >= 0 ? "+" : ""}${net} ${net >= minNetImprovement ? ">=" : "<"} minNetImprovement ${minNetImprovement})`);
  const restored = agent({ name: "Shipping desk", instructions: "Answer shipping questions.",
    model: provenance.rollbackModelId });
  console.log(`rollback: agent({ ..., model: "${restored.spec.model}" }) -> serves base model ` +
    `${restored.spec.model} again (prior to candidate ${receipt.candidateModelId})`);
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();
