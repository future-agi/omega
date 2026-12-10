// Move memory from Zep: facts with valid_at, invalid_at, created_at and expired_at. Each fact becomes a
// record with a bi-temporal envelope, so a search can ask what held, or what was known, at a date.
import {
  createBitemporalEnvelope,
  InMemoryMemoryStore,
  type MemoryAsOf,
  type MemoryStore
} from "@omega/memory";

/** One fact (an edge) as Zep returns it. */
export interface ZepFact {
  readonly uuid: string;
  readonly fact: string;
  readonly valid_at: string;
  readonly invalid_at?: string | null;
  readonly created_at: string;
  readonly expired_at?: string | null;
}

type TemporalStore = MemoryStore & Pick<InMemoryMemoryStore, "applyTemporalEnvelope">;

export async function importZepFacts(
  facts: readonly ZepFact[],
  userId: string,
  store: TemporalStore
) {
  for (const fact of facts) {
    const record = await store.put({
      scope: "user",
      ownerId: userId,
      kind: "semantic",
      content: fact.fact,
      tags: ["zep"],
      importance: 0.7,
      metadata: { importedFrom: "zep", originalId: fact.uuid }
    });
    const envelope = createBitemporalEnvelope({
      validFrom: fact.valid_at, // (1)
      ...(fact.invalid_at ? { validTo: fact.invalid_at } : {}),
      recordedAt: fact.created_at, // (2)
      ...(fact.expired_at ? { invalidatedAt: fact.expired_at } : {})
    });
    await store.applyTemporalEnvelope(record.id, envelope);
  }
}

export async function main() {
  const store = new InMemoryMemoryStore();
  await importZepFacts([
    {
      uuid: "e1", fact: "Robbie works at Acme.",
      valid_at: "2024-02-01T00:00:00Z", invalid_at: "2026-01-31T00:00:00Z",
      created_at: "2024-02-03T00:00:00Z", expired_at: "2026-02-02T00:00:00Z"
    },
    {
      uuid: "e2", fact: "Robbie works at Globex.",
      valid_at: "2026-02-01T00:00:00Z", created_at: "2026-02-02T00:00:00Z"
    }
  ], "robbie", store);

  const ask = async (label: string, asOf?: MemoryAsOf) => {
    const query = { text: "Where does Robbie work?", scopes: ["user" as const], ownerId: "robbie" };
    const hits = await store.search(asOf ? { ...query, asOf } : query); // (3)
    console.log(`${label}: ${hits.map((hit) => hit.record.content).join(" | ")}`);
    return hits.map((hit) => hit.record.content);
  };
  return {
    now: await ask("now"),
    mid2025: await ask("true in June 2025", { validTime: "2025-06-01T00:00:00Z" })
  };
}

if (process.argv[1] === import.meta.filename) await main();
