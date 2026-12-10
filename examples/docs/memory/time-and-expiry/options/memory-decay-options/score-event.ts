// MemoryDecayOptions: score one event-log memory at one instant, by its tier and validated use.
import { createMemoryEventLog, createMemoryScopeRef, scoreMemoryEvent } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-agent", source: "runtime" as const };
  const recordedAt = "2026-09-01T00:00:00.000Z";
  const observed = log.append({ kind: "observe", scope, producer, recordedAt,
    content: { text: "Deploys take 12 minutes." } });
  const claim = log.append({ kind: "claim", scope, producer, recordedAt,
    content: { text: "Deploys never fail on Fridays." } });
  const executed = log.append({ kind: "claim", scope, producer, recordedAt,
    groundTruthReceiptRef: "gtr-deploy-42", content: { text: "Deploy 42 passed its checks." } });

  const now = "2026-09-08T00:00:00.000Z"; // (1) one week later
  const rows = {
    "observe": scoreMemoryEvent(observed, { now, tier: "unverified" }), // (2)
    "claim": scoreMemoryEvent(claim, { now, tier: "unverified" }),
    "claim with a receipt": scoreMemoryEvent(executed, { now, tier: "unverified" }),
    "claim, durable": scoreMemoryEvent(claim, { now, tier: "durable" }),
    "claim, 3 validated uses": scoreMemoryEvent(claim, {
      now, tier: "unverified",
      usage: { validatedUseCount: 3, lastValidatedAt: "2026-09-07T00:00:00.000Z" } // (3)
    })
  };
  for (const [label, score] of Object.entries(rows)) {
    console.log(`${label}: ${score.evidenceClass}, score ${score.score.toFixed(3)} ` +
      `(weight ${score.tierWeight}, recency ${score.recencyFactor.toFixed(3)})`);
  }
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
