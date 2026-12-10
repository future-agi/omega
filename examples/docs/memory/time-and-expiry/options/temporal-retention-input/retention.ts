// TemporalRetentionInput: which memories are candidates for eviction, and why the rest are kept.
import { decideTemporalRetention, type TemporalRetentionInput } from "@omega/memory";

export async function main() {
  const idle: TemporalRetentionInput = {
    retentionClass: "operational",
    anchoredAt: "2026-06-01T00:00:00.000Z",
    now: "2026-07-29T00:00:00.000Z" // 58 days later
  };
  const cases: Record<string, TemporalRetentionInput> = {
    "operational, uncited": idle, // (1)
    "operational, cited once": { ...idle, usage: { citedUses: 1, lastCitedAt: "2026-06-02" } },
    "operational, 90-day window": { ...idle, config: { maxUnusedDays: 90 } }, // (2)
    "operational, contested": { ...idle, contested: true }, // (3)
    "operational, superseded": { ...idle, superseded: true },
    "taught, uncited": { ...idle, retentionClass: "taught" } // (4)
  };
  const verdicts: Record<string, string> = {};
  for (const [label, input] of Object.entries(cases)) {
    const decision = decideTemporalRetention(input);
    verdicts[label] = decision.verdict;
    console.log(`${label}: ${decision.verdict}. ${decision.reason}`);
  }
  return verdicts;
}

if (process.argv[1] === import.meta.filename) await main();
