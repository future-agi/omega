// `usage` and `decay`: what reorders memories of equal relevance in the decay law.
import { createMemoryEventLog, createMemoryScopeRef, packContext } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const fresh = log.append({ kind: "claim", scope, producer, recordedAt: "2026-09-24T09:00:00.000Z",
    content: { text: "Restart the queue worker when it stalls." } });
  const proven = log.append({ kind: "observe", scope, producer,
    recordedAt: "2026-09-04T09:00:00.000Z",
    content: { text: "Clearing the cache fixed the stalled queue." } });
  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };
  const order = (pack: ReturnType<typeof packContext>) => pack.items.map((item) => item.content);

  const plain = packContext([fresh, proven], base); // (1)
  const used = packContext([fresh, proven], {
    ...base,
    usage: new Map([
      [proven.id, { validatedUseCount: 7, lastValidatedAt: "2026-09-23T09:00:00.000Z" }]
    ])
  }); // (2)
  const slowDecay = packContext([fresh, proven], {
    ...base,
    decay: { halfLifeMsByTier: { unverified: 90 * 24 * 60 * 60 * 1000 } } // (3)
  });
  return { plain: order(plain), used: order(used), slowDecay: order(slowDecay) };
}

if (process.argv[1] === import.meta.filename) await main();
