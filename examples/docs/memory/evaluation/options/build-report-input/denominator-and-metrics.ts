/**
 * `BuildReportInput`: the fields that identify a run, its denominator and its metrics.
 * `buildReport` returns a report or throws; each refusal below would have misled its reader.
 */
import { buildReport, type BuildReportInput } from "@omega/memory/eval";

const input: BuildReportInput = {
  benchmarkId: "longmemeval", // (1)
  split: "s",
  source: "huggingface.co/datasets/xiaowu0162/longmemeval",
  granularity: "turn",
  systemUnderTest: "InMemoryMemoryStore hybrid graph=on",
  grader: { kind: "labelled-substitute", name: "recall_all@k", source: "docs example" },
  denominator: { // (2)
    scored: 419,
    available: 470,
    exclusions: [{ reason: "no evidence corpus ids under upstream construction", count: 51 }]
  },
  metrics: [ // (3)
    {
      name: "recall_all@10",
      value: 0.5,
      n: 419,
      byType: [
        { type: "single-session", value: 0.6, n: 298 },
        { type: "multi-session", value: 0.25, n: 121 }
      ]
    }
  ],
  startedAt: "2026-01-01T00:00:00.000Z", // (4)
  finishedAt: "2026-01-01T00:10:00.000Z",
  notes: ["Illustrative values, not a measurement."]
};

function refusal(change: Partial<BuildReportInput>): string {
  try {
    buildReport({ ...input, ...change });
    return "accepted";
  } catch (error) {
    return (error as Error).message.split(".")[0]!;
  }
}

export async function main() {
  const report = buildReport(input);
  const refusals = {
    unexplainedDrop: refusal({ denominator: { scored: 419, available: 470, exclusions: [] } }),
    moreScoredThanAvailable: refusal({
      denominator: { scored: 471, available: 470, exclusions: [] }
    }),
    emptyMetric: refusal({ metrics: [{ name: "recall_all@10", value: 0, n: 0 }] }),
    partialBreakdown: refusal({
      metrics: [{
        name: "recall_all@10",
        value: 0.5,
        n: 419,
        byType: [{ type: "single-session", value: 0.6, n: 298 }]
      }]
    }),
    comparison: refusal({ metrics: [{ name: "recall_all@10 vs baseline", value: 0.05, n: 419 }] })
  };
  for (const [name, message] of Object.entries(refusals)) console.log(`${name}: ${message}`);
  return { report, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
