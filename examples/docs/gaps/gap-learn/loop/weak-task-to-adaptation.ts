// The learning loop, complex example: from weak tasks an eval finds to a gated adaptation, twice.
// Loop 1 learns shipping answers and is promoted. Loop 2 learns refund answers but forgets
// shipping: the delayed replay of loop 1's held-out tasks refuses it, the refusal is archived, and
// loop 3 skips the same evidence. The genealogy, the retention report and the ledger show it all.
import {
  EchoOmegaTrainer,
  InMemoryOmegaNegativeLearningStore,
  agent,
  assembleReplaySet,
  buildLearningGenealogy,
  computeLifelongRetention,
  createEvalRunRecord,
  createLearningExperiencesFromEvalRunRecord,
  createOmega,
  createProviderFromModel,
  createSelfImprovementLedger,
  evalSuite,
  runAgent,
  runOmegaSelfLearningLoop,
  summarizeLearningGenealogy,
  weakTaskDatasetRowsFromLearningExperiences,
  type OmegaReplayFixture,
  type OmegaSelfLearningLoopEvaluator,
  type OmegaTrainer,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";

const AT = "2026-09-27T09:00:00.000Z";
const INSTRUCTIONS = "You answer shipping and refund questions in one short phrase.";
export const SHIPPING: [string, string][] = [
  ["How fast is standard shipping?", "2 business days"],
  ["When will my parcel arrive?", "2 business days"],
  ["Do you ship on weekends?", "no weekend shipping"],
  ["Can I track my parcel?", "tracking link"],
  ["Do you ship abroad?", "EU only"]
];
export const REFUNDS: [string, string][] = [
  ["How long do I have to ask for a refund?", "30 days"],
  ["Do you refund shipping costs?", "shipping is not refunded"],
  ["How is my refund paid?", "original payment method"],
  ["How long does a refund take?", "5 business days"],
  ["Can I get a refund without a receipt?", "order number"]
];
const EXPECTED = new Map([...SHIPPING, ...REFUNDS]);

/** The desk on one model id. The loop hands the evaluator the base model or a trained candidate. */
function desk(model: string) {
  return agent({ name: "Billing desk", instructions: INSTRUCTIONS, model: `openai:${model}` });
}
async function ask(model: string, question: string) {
  return String((await runAgent(desk(model), question)).content);
}
const passes = (question: string, answer: string) =>
  answer.toLowerCase().includes((EXPECTED.get(question) ?? "\u0000").toLowerCase());

/** Run an eval suite on the deployed model and turn its failed cases into weak-task rows. */
async function weakTasks(model: string, name: string, cases: [string, string][]) {
  const app = createOmega({
    providers: [createProviderFromModel(`openai:${model}`)],
    agents: [desk(model)]
  });
  const suite = evalSuite({
    name,
    cases: cases.map(([input, expected], i) => ({
      id: `${name}-${i + 1}`, input, expectedOutputContains: expected
    }))
  });
  const result = await app.evaluate(suite); // (1)
  const record = createEvalRunRecord({ suite, agent: desk(model).spec, result });
  const experiences = createLearningExperiencesFromEvalRunRecord(record); // (2)
  return weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: AT });
}

export async function main(trainer: OmegaTrainer = new EchoOmegaTrainer({ at: AT })) {
  const lines: string[] = [];
  const negative = new InMemoryOmegaNegativeLearningStore(); // (3)
  const ledger = createSelfImprovementLedger({ clock: () => AT });

  // The replay gate's evaluator is synchronous: score the old tasks while the loop evaluates the
  // candidate, and look the results up when the gate asks.
  const replayed = new Map<string, boolean>();
  const evaluatorFor = (base: string, replaySet: readonly OmegaReplayFixture[]) => {
    const evaluate: OmegaSelfLearningLoopEvaluator = async (rows, modelId) => { // (4)
      const results: Record<string, { passed: boolean }> = {};
      for (const row of rows) {
        results[row.rowId] = { passed: passes(row.taskInput, await ask(modelId, row.taskInput)) };
      }
      for (const fixture of modelId === base ? [] : replaySet) {
        replayed.set(fixture.fixtureId, passes(fixture.label, await ask(modelId, fixture.label)));
      }
      return results;
    };
    return evaluate;
  };
  type Rows = OmegaWeakTaskDatasetRow[];
  const loop = (rows: Rows, base: string, replaySet: OmegaReplayFixture[] = []) =>
    runOmegaSelfLearningLoop({
      rows,
      baseModel: base,
      deps: { trainer, evaluate: evaluatorFor(base, replaySet) },
      policy: { minRowsPerCapability: 5, minTotalRows: 5 },
      holdoutRatio: 0.4,
      negativeLearningStore: negative,
      replaySet, // (5)
      replayEvaluate: (fixture) => ({ passed: replayed.get(fixture.fixtureId) ?? false }),
      at: AT
    });

  let deployed = "gpt-4o-mini";
  const shippingRows = await weakTasks(deployed, "shipping", SHIPPING);
  const first = await loop(shippingRows, deployed); // (1)
  lines.push(`loop 1 (${shippingRows.length} weak shipping tasks): ${first.outcome}, ` +
    `mode ${first.selectedAdaptationMode}, held-out +${first.gate?.improved.length}` +
    `/-${first.gate?.regressed.length}`);
  if (first.outcome === "promoted" && first.candidateModelId !== undefined) {
    deployed = first.candidateModelId;
    const after = (first.gate?.improved.length ?? 0) / (first.gate?.comparedTasks ?? 1);
    ledger.record({
      component: "agent", target: "shipping", change: "adapted on weak shipping tasks",
      metric: "held-out pass rate", before: 0, after, evidence: first.loopId
    });
  }

  const replaySet = assembleReplaySet({ // (2)
    holdoutRows: shippingRows
      .filter((row) => first.provenance.holdoutRowIds.includes(row.rowId))
      .map((row) => ({ row, loopId: first.loopId }))
  });
  const refundRows = await weakTasks(deployed, "refunds", REFUNDS);
  const second = await loop(refundRows, deployed, replaySet); // (3)
  const replay = second.replayGate;
  lines.push(`loop 2 (${refundRows.length} weak refund tasks): ${second.outcome}; ` +
    `held-out +${second.gate?.improved.length}/-${second.gate?.regressed.length}, ` +
    `replay of ${replay?.replayFixtureCount} old tasks: ${replay?.decision} ` +
    `(regressed: ${replay?.regressedCapabilities.join(", ")})`);
  ledger.record({
    component: "agent", target: "refunds", change: "refused: the candidate forgot shipping",
    metric: "held-out pass rate", before: 0, after: 0, evidence: second.loopId
  });

  const third = await loop(refundRows, deployed, replaySet); // (4)
  lines.push(`loop 3 (same evidence): ${third.outcome}`);

  const entries = await negative.list(); // (5)
  const onDeployed = entries.filter((entry) => entry.baseModel === deployed).length;
  lines.push(`negative learning: ${entries.length} entry, ${onDeployed} for the model in service`);
  const receipts = [first, second, third];
  const genealogy = buildLearningGenealogy({ receipts, negativeEntries: entries });
  for (const node of genealogy.nodes) {
    lines.push(`  genealogy ${node.source} ${node.capability}: ${node.outcome}` +
      `${node.isHead ? " (head)" : ""}${node.rejectedBranch ? " (rejected branch)" : ""}`);
  }
  const summary = summarizeLearningGenealogy(genealogy);
  lines.push(`genealogy: ${summary.promotions} promoted, ${summary.rejections} rejected, ` +
    `${summary.aborts} skipped, head ${Object.keys(summary.currentHeads).join(", ")}`);
  const retention = computeLifelongRetention({ receipts }); // (6)
  lines.push(`retention: ${retention.totalLearnedCompetencies} learned, ` +
    `${retention.forgettingCount} regression caught by replay, score ${retention.retentionScore}`);
  for (const target of ledger.improvementTargets()) { // (7)
    lines.push(`ledger: ${target.target} ${target.reason}, stage ${target.stage}`);
  }
  lines.push(`still serving the loop 1 model: ${deployed === first.candidateModelId}`);
  for (const line of lines) console.log(line);
  return { first, second, third, entries, genealogy, retention, ledger, deployed, lines };
}

if (process.argv[1] === import.meta.filename) await main();
