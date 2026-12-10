// Discovery: an agent surprised by checkout latency imagines what could explain it, tests each idea
// against the current behaviour, and proposes the winner. Nothing is applied: every result is a
// proposal with a rollback reference, for you or a promotion gate to act on.
import {
  conjectureToExperimentVariant,
  imagine,
  runDiscoveryLoop,
  runExperiment,
  type ExperimentVariant,
  type ImaginationKnowledgeItem,
  type VariantEvaluator
} from "@omega/core";

const AT = "2026-09-27T00:00:00.000Z";

export const KNOWN: ImaginationKnowledgeItem[] = [
  {
    id: "retries",
    content: "Retries with backoff fix flaky payment calls",
    domain: "payments",
    assumptions: ["payment failures are transient"]
  },
  {
    id: "cache",
    content: "A warm cache keeps checkout reads fast",
    domain: "storage",
    assumptions: ["reads dominate writes"]
  }
];

/** Your measurement of one idea, for example a replayed load test. Higher is better. */
export const measure: VariantEvaluator = (variant) => {
  const challenged = String(variant.descriptor.challengedAssumption ?? "");
  const score = challenged === "payment failures are transient" ? 0.82 : 0.4;
  return { variant, score, passed: true };
};

export async function main() {
  const current: ExperimentVariant = { id: "current", descriptor: {} };
  const ideas = imagine(KNOWN, { maxConjectures: 3, at: AT }); // (1)
  const experiment = await runExperiment({ // (2)
    goal: "cut checkout p99",
    variants: ideas.map(conjectureToExperimentVariant),
    evaluator: measure,
    baseline: current,
    baselineMargin: 0.1
  });
  const discovery = await runDiscoveryLoop({ // (3)
    enabled: true,
    signals: [
      { topic: "checkout latency", predictionError: 0.5, priorError: 0.8, confidence: 0.4 }
    ],
    knowledge: KNOWN,
    evaluator: measure,
    baseline: current,
    at: AT
  });

  const lines = [
    ...ideas.map((i) => `idea (${i.structure}, ${i.rankScore}): ${i.text.slice(0, 56)}…`),
    `experiment: winner scores ${"winnerScore" in experiment ? experiment.winnerScore : "-"}, ` +
      `retain proposal applied: ${"retainProposal" in experiment
        ? experiment.retainProposal?.applied : "-"}`,
    `discovery: ${discovery.outcome}, next action ${discovery.proposal?.action.kind}, ` +
      `+${discovery.proposal?.improvement.toFixed(2)} over current`
  ];
  for (const line of lines) console.log(line);
  return { ideas, experiment, discovery, lines };
}

if (process.argv[1] === import.meta.filename) await main();
