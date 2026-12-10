// `now`: the clock that stamps `explainedAt`. Inject one to make an explanation reproducible.
import { InMemoryMemoryStore, explainMemoryRecall, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
    content: "Refund approval needs a manager." });
  const query: MemoryQuery = { text: "refund", scopes: ["workspace"], workspaceId: "acme" };

  const byDefault = await explainMemoryRecall(store, query); // (1)
  const pinned = await explainMemoryRecall(store, query, {
    now: () => "2026-01-15T09:00:00.000Z" // (2)
  });
  const recent = Math.abs(Date.parse(byDefault.explainedAt) - Date.now()) < 60_000;
  console.log(`default: ${recent ? "the current time" : byDefault.explainedAt}`);
  console.log(`pinned:  ${pinned.explainedAt}`);
  return { byDefault: byDefault.explainedAt, pinned: pinned.explainedAt };
}

if (process.argv[1] === import.meta.filename) await main();
