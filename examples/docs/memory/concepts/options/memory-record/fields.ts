// MemoryRecord's fields at work: the store assigns id and timestamps, a tag is matched like the
// content, kind narrows what a search admits, and metadata.expiresAt hides an expired record.
import { InMemoryMemoryStore, type MemoryKind } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const base = { scope: "global" as const, importance: 0.5 };
  const card = await store.put({
    ...base,
    content: "Card payments settle in two days.",
    tags: ["billing"] // (1)
  });
  await store.put({
    ...base,
    kind: "procedural", // (2)
    content: "Refund billing errors within one day.",
    tags: []
  });
  await store.put({
    ...base,
    content: "Promo code WINTER10 takes 10% off billing.",
    tags: [],
    metadata: { expiresAt: "2025-01-01T00:00:00.000Z" } // (3)
  });

  const search = async (kinds?: MemoryKind[]) => {
    const query = { text: "billing", scopes: ["global" as const], ...(kinds ? { kinds } : {}) };
    return (await store.search(query)).map((hit) => hit.record.content);
  };
  const assigned = { id: card.id, createdAt: card.createdAt, updatedAt: card.updatedAt }; // (4)
  return { assigned, billing: await search(), procedural: await search(["procedural"]) };
}

if (process.argv[1] === import.meta.filename) await main();
