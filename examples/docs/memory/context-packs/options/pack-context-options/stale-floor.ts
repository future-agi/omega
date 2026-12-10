// `staleScoreFloor`: drop a memory whose decay score has fallen below a floor instead of packing it.
import { createMemoryEventLog, createMemoryScopeRef, packContext } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const candidates = [
    log.append({ kind: "claim", scope, producer, recordedAt: "2026-09-24T09:00:00.000Z",
      content: { text: "The on-call rota changed this week." } }),
    log.append({ kind: "claim", scope, producer, recordedAt: "2026-06-01T09:00:00.000Z",
      content: { text: "The on-call rota is on the wiki." } })
  ];
  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };

  const everything = packContext(candidates, base); // (1)
  const fresh = packContext(candidates, { ...base, staleScoreFloor: 0.01 }); // (2)
  return { everything, fresh };
}

if (process.argv[1] === import.meta.filename) await main();
