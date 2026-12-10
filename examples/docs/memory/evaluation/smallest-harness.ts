import { InMemoryMemoryStore } from "@omega/memory";
import {
  aggregate,
  buildReport,
  ingestCorpus,
  memoryStoreRanker,
  oracleRanker,
  runRetrieval,
  shuffleRanker,
  type MemoryEvalDataset
} from "@omega/memory/eval";

const dataset: MemoryEvalDataset = {
  benchmarkId: "docs-toy",
  split: "v1",
  source: "examples/docs/memory/evaluation/smallest-harness.ts",
  granularity: "fact",
  corpus: [
    { id: "t1", sessionId: "ops", text: "Deploys need the staging smoke test first." },
    { id: "t2", sessionId: "ops", text: "The staging cluster is called Vega." },
    { id: "t3", sessionId: "finance", text: "Invoices above 50000 USD need a second signature." },
    { id: "t4", sessionId: "finance", text: "The controller gives every second signature." },
    { id: "t5", sessionId: "office", text: "Lunch is at noon on Fridays." },
    { id: "t6", sessionId: "office", text: "The printer is on floor two." }
  ],
  questions: [
    { id: "q1", text: "What do deploys need first?", goldAnswer: "a staging smoke test",
      questionType: "single-hop", evidenceIds: ["t1"] },
    { id: "q2", text: "Who signs invoices above 50000 USD?", goldAnswer: "the controller",
      questionType: "multi-hop", evidenceIds: ["t3", "t4"] },
    { id: "q3", text: "When is lunch on Fridays?", goldAnswer: "noon",
      questionType: "single-hop", evidenceIds: ["t5"] },
    { id: "q4", text: "What is the CEO's salary?", goldAnswer: "not in memory",
      questionType: "abstention", evidenceIds: [], abstention: true }
  ]
};

export async function main() {
  const store = new InMemoryMemoryStore();
  const tenant = { scope: "workspace" as const, workspaceId: "eval" };
  await ingestCorpus(store, dataset.corpus, { ...tenant, runId: "docs" }); // (1)
  const query = { scopes: ["workspace" as const], workspaceId: "eval" };
  const rankers = [
    memoryStoreRanker(store, { label: "store", query }),
    shuffleRanker(), // (2)
    oracleRanker()
  ];
  const outcomes = [];
  for (const ranker of rankers) {
    const outcome = await runRetrieval(ranker, dataset, { cutoffs: [1, 3] }); // (3)
    const at1 = aggregate(outcome.results, "turn", 1, "recallAll").value.toFixed(4);
    const at3 = aggregate(outcome.results, "turn", 3, "recallAll");
    console.log(`${outcome.ranker}: recall_all@1 ${at1}, @3 ${at3.value.toFixed(4)} (n=${at3.n})`);
    outcomes.push(outcome);
  }

  const [ours] = outcomes;
  const recall3 = aggregate(ours!.results, "turn", 3, "recallAll");
  const report = buildReport({ // (4)
    ...dataset,
    systemUnderTest: "InMemoryMemoryStore hybrid",
    grader: { kind: "labelled-substitute", name: "recall_all@k", source: "docs example" },
    denominator: {
      scored: recall3.n,
      available: dataset.questions.length,
      exclusions: ours!.skipped.map((skip) => ({ reason: skip.reason, count: 1 }))
    },
    metrics: [{ name: "recall_all@3", value: recall3.value, n: recall3.n }],
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z"
  });
  const { scored, available } = report.denominator;
  console.log(`report ${report.benchmarkId}/${report.split}: scored ${scored} of ${available}`);
  return { outcomes, report };
}

if (process.argv[1] === import.meta.filename) await main();
