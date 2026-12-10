// TemporalDecayInput: score one memory's weight at one instant.
import { scoreTemporalDecay, type TemporalDecayInput } from "@omega/memory";

export async function main() {
  const base: TemporalDecayInput = {
    retentionClass: "taught", // (1)
    anchoredAt: "2026-01-01T00:00:00.000Z", // (2)
    now: "2026-07-29T00:00:00.000Z" // (3)
  };
  const rows: Record<string, TemporalDecayInput> = {
    "taught, never cited": base,
    "derived, never cited": { ...base, retentionClass: "derived" },
    "operational, never cited": { ...base, retentionClass: "operational" },
    "taught, cited 3 times, last in July": {
      ...base, usage: { citedUses: 3, lastCitedAt: "2026-07-20T00:00:00.000Z" } // (4)
    },
    "taught, linked to 40 facts": { ...base, usage: { citedUses: 0, linkedCount: 40 } } // (5)
  };
  const weights: Record<string, number> = {};
  for (const [label, input] of Object.entries(rows)) {
    const score = scoreTemporalDecay(input);
    weights[label] = score.weight;
    console.log(`${label}: weight ${score.weight.toPrecision(3)}, ` +
      `idle ${Math.round(score.idleMs / 86_400_000)} days`);
  }
  return weights;
}

if (process.argv[1] === import.meta.filename) await main();
