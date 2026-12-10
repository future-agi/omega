// MemoryQuery's filters: scopes, kinds and tags decide which records a search may return; limit
// caps how many; retrieval.mode "exact" turns the search into a substring lookup.
import { InMemoryMemoryStore, type MemoryKind, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string, kind: MemoryKind, tags: string[]) =>
    store.put({ scope: "global", kind, content, tags, importance: 0.5 });
  await put("Refunds over 500 USD need a manager.", "procedural", ["refunds", "finance"]);
  await put("Refunds go back to the original card.", "semantic", ["refunds"]);
  await put("Ada asked about a refund on Monday.", "episodic", ["support"]);

  const search = async (query: Partial<MemoryQuery>) => {
    const hits = await store.search({ text: "refund refunds", scopes: ["global"], ...query });
    return hits.map((hit) => hit.record.content);
  };
  return {
    all: await search({}),
    procedural: await search({ kinds: ["procedural"] }), // (1)
    finance: await search({ tags: ["finance", "billing"] }), // (2)
    top1: await search({ limit: 1 }), // (3)
    noScope: await search({ scopes: [] }), // (4)
    exact: await search({ text: "original card", retrieval: { mode: "exact" } }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) await main();
