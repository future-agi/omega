// MemoryDecayConfig: override the event-log decay law's half-lives, weights and boost.
import {
  MemoryReadError,
  createMemoryEventLog,
  createMemoryScopeRef,
  scoreMemoryEvent,
  type MemoryDecayConfig
} from "@omega/memory";

const DAY = 24 * 60 * 60 * 1000;

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const event = log.append({ kind: "claim", scope, producer: { id: "ops", source: "runtime" },
    recordedAt: "2026-08-01T00:00:00.000Z", content: { text: "Staging resets nightly." } });
  const options = {
    now: "2026-08-29T00:00:00.000Z",
    tier: "unverified" as const,
    usage: { validatedUseCount: 7 }
  };
  const configs: Record<string, MemoryDecayConfig | undefined> = {
    "defaults": undefined,
    "halfLifeMsByTier.unverified 28 days": { halfLifeMsByTier: { unverified: 28 * DAY } }, // (1)
    "evidenceWeights.unverified 0.7": { evidenceWeights: { unverified: 0.7 } }, // (2)
    "accessBoostWeight 0": { accessBoostWeight: 0 } // (3)
  };
  const scores: Record<string, number> = {};
  for (const [label, config] of Object.entries(configs)) {
    scores[label] = scoreMemoryEvent(event, { ...options, ...(config ? { config } : {}) }).score;
    console.log(`${label}: ${scores[label]!.toFixed(4)}`);
  }
  let refused = "";
  try {
    scoreMemoryEvent(event, { ...options, config: { halfLifeMsByTier: { durable: 0 } } }); // (4)
  } catch (error) {
    if (!(error instanceof MemoryReadError)) throw error;
    refused = error.code;
  }
  console.log(`halfLifeMsByTier.durable 0: ${refused}`);
  return { scores, refused };
}

if (process.argv[1] === import.meta.filename) await main();
