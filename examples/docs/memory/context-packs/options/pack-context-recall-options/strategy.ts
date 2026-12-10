// `strategy`: the named retrieval law the pack reports, and the graph knobs it may bring.
import { createMemoryEventLog, createMemoryScopeRef, packContextWithRecall } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const candidates = [
    log.append({ kind: "claim", scope, producer, content: { text: "Deploys need a ticket." } })
  ];
  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };
  const query = "How many deploys failed in total?";

  const auto = await packContextWithRecall(candidates, { ...base, query }); // (1)
  const pinned = await packContextWithRecall(candidates, {
    ...base,
    query,
    strategy: "relational"
  });
  const off = await packContextWithRecall(candidates, { ...base, query, strategy: "off" }); // (2)
  return { auto: auto.strategy, pinned: pinned.strategy, off: "strategy" in off };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
