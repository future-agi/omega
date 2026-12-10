// BitemporalEnvelopeInput: the defaults createBitemporalEnvelope fills in, and what it refuses.
import {
  MemoryTemporalError,
  createBitemporalEnvelope,
  type BitemporalEnvelopeInput
} from "@omega/memory";

export async function main() {
  const inputs: Array<[string, BitemporalEnvelopeInput]> = [
    ["minimal", { validFrom: "2026-01-01", recordedAt: "2026-01-02" }], // (1)
    ["validTo before validFrom",
      { validFrom: "2026-01-01", validTo: "2025-12-31", recordedAt: "2026-01-02" }],
    ["invalidatedAt before recordedAt",
      { validFrom: "2026-01-01", recordedAt: "2026-01-02", invalidatedAt: "2026-01-01" }],
    ["supersededBy alone",
      { validFrom: "2026-01-01", recordedAt: "2026-01-02", supersededBy: "mem_new" }], // (2)
    ["unparseable validFrom", { validFrom: "next spring", recordedAt: "2026-01-02" }]
  ];
  const outcomes: Record<string, string> = {};
  for (const [label, input] of inputs) {
    try {
      outcomes[label] = JSON.stringify(createBitemporalEnvelope(input));
    } catch (error) {
      if (!(error instanceof MemoryTemporalError)) throw error;
      outcomes[label] = error.code; // (3)
    }
    console.log(`${label}: ${outcomes[label]}`);
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main();
