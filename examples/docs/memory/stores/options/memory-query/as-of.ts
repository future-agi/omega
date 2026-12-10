// MemoryQuery.asOf: replay what memory held at an instant. A superseded record is out of view now
// and back in view then, because its envelope closes its interval instead of deleting it.
import { createBitemporalEnvelope, InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string) =>
    store.put({ scope: "global", content, tags: [], importance: 0.5 });
  const old = await put("The office opens at 08:00.");
  const current = await put("The office opens at 09:00.");
  const changeover = "2026-06-01T00:00:00.000Z";
  await store.applyTemporalEnvelope(old.id, createBitemporalEnvelope({ // (1)
    validFrom: "2025-01-01T00:00:00.000Z",
    validTo: changeover,
    recordedAt: "2025-01-01T00:00:00.000Z",
    invalidatedAt: changeover,
    supersededBy: current.id,
    coverage: "asserted"
  }));
  await store.applyTemporalEnvelope(current.id, createBitemporalEnvelope({
    validFrom: changeover,
    recordedAt: changeover,
    supersedes: old.id,
    coverage: "asserted"
  }));

  const ask = async (asOf?: { validTime: string }) => {
    const query = { text: "office opens", scopes: ["global" as const] };
    const hits = await store.search(asOf ? { ...query, asOf } : query);
    return hits.map((hit) => hit.record.content);
  };
  const march2026 = await ask({ validTime: "2026-03-01T12:00:00.000Z" }); // (2)
  return { now: await ask(), march2026 };
}

if (process.argv[1] === import.meta.filename) await main();
