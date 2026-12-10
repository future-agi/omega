// BitemporalEnvelopeInput: how each field changes what an as-of query sees.
import {
  createBitemporalEnvelope,
  evaluateTemporalVisibility,
  type MemoryAsOf
} from "@omega/memory";

export async function main() {
  const since = { validFrom: "2026-01-01", recordedAt: "2026-01-01" };
  const envelopes = {
    "open": createBitemporalEnvelope(since),
    "learned late": createBitemporalEnvelope({ ...since, recordedAt: "2026-03-01" }), // (1)
    "time-boxed": createBitemporalEnvelope({ // (2)
      ...since, validTo: "2026-04-01", coverage: "asserted"
    }),
    "retracted": createBitemporalEnvelope({ ...since, invalidatedAt: "2026-02-15" }), // (3)
    "superseded": createBitemporalEnvelope({ // (4)
      ...since, validTo: "2026-03-01", invalidatedAt: "2026-03-10", supersededBy: "mem_next"
    }),
    "contested": createBitemporalEnvelope({ ...since, openDecisionId: "dec_7" }) // (5)
  };
  const instants: Record<string, MemoryAsOf> = {
    "Feb": { validTime: "2026-02-01" },
    "May": { validTime: "2026-05-01" },
    "May, as believed in Feb": { validTime: "2026-05-01", transactionTime: "2026-02-01" } // (6)
  };
  const table: Record<string, string[]> = {};
  for (const [label, envelope] of Object.entries(envelopes)) {
    table[label] = Object.entries(instants).map(([name, asOf]) => {
      const seen = evaluateTemporalVisibility(envelope, asOf);
      return `${name}: ${seen.reason}${seen.contested ? " (contested)" : ""}`;
    });
    console.log(`${label} (${envelope.coverage}) -> ${table[label]!.join("; ")}`);
  }
  const untimed = evaluateTemporalVisibility(undefined, { validTime: "2026-05-01" }); // (7)
  console.log(`no envelope -> ${untimed.reason}, coverage ${untimed.coverage}`);
  return { table, untimed };
}

if (process.argv[1] === import.meta.filename) await main();
