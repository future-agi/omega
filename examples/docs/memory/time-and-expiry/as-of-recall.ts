import {
  InMemoryMemoryStore,
  createBitemporalEnvelope,
  planSupersession,
  type MemoryAsOf
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const fact = (content: string) =>
    store.put({ scope: "global", content, tags: ["policy"], importance: 0.9 });
  const old = await fact("The approval limit is 5,000 USD.");
  const current = await fact("The approval limit is 12,000 USD.");

  const since2025 = createBitemporalEnvelope({ validFrom: "2025-01-01", recordedAt: "2025-01-01" });
  const learnedLate = createBitemporalEnvelope({ // (1)
    validFrom: "2026-01-01",
    recordedAt: "2026-03-05"
  });
  const plan = planSupersession( // (2)
    { id: old.id, authority: "human", envelope: since2025 },
    { id: current.id, authority: "human", envelope: learnedLate }
  );
  await store.applyTemporalEnvelope(old.id, plan.heldEnvelope); // (3)
  await store.applyTemporalEnvelope(current.id, plan.incomingEnvelope);

  const ask = async (label: string, asOf?: MemoryAsOf) => {
    const query = { text: "approval limit", scopes: ["global" as const] };
    const hits = await store.search(asOf ? { ...query, asOf } : query); // (4)
    console.log(`${label}: ${hits.map((hit) => hit.record.content).join(" | ")}`);
    return hits.map((hit) => hit.record.content);
  };
  return [
    await ask("now"),
    await ask("true in June 2025", { validTime: "2025-06-01" }),
    await ask("true in June 2026", { validTime: "2026-06-01" }),
    await ask("believed in February 2026", {
      validTime: "2026-02-01",
      transactionTime: "2026-02-01" // (5)
    })
  ];
}

if (process.argv[1] === import.meta.filename) await main();
