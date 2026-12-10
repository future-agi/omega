import {
  InMemoryMemoryStore,
  MemoryTemporalError,
  createBitemporalEnvelope,
  type BitemporalEnvelope
} from "@omega/memory";

async function attempt(action: () => Promise<unknown>) {
  try {
    const value = await action();
    return value === undefined ? "returned undefined" : "succeeded";
  } catch (error) {
    if (!(error instanceof MemoryTemporalError)) throw error;
    return `threw ${error.code}`;
  }
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const fine = await store.put({ scope: "global", content: "Parking is on level 2.",
    tags: [], importance: 0.5 });
  const envelope = createBitemporalEnvelope({ validFrom: "2026-01-01", recordedAt: "2026-01-01" });
  const untimed = { ...envelope, coverage: "untimed" } as unknown as BitemporalEnvelope;

  const results = {
    "apply an unreadable envelope": await attempt(
      () => store.applyTemporalEnvelope(fine.id, untimed)), // (1)
    "apply to an unknown id": await attempt(() => store.applyTemporalEnvelope("mem_missing",
      createBitemporalEnvelope({ validFrom: "2026-01-01", recordedAt: "2026-01-01" }))), // (2)
    "search before a bad put": await attempt(
      () => store.search({ text: "parking", scopes: ["global"] }))
  };
  await store.put({ scope: "global", content: "Visitor parking is closed.", tags: [],
    importance: 0.5, metadata: { omegaTemporal: { protocol: "draft" } } }); // (3)
  const after = await attempt(() => store.search({ text: "parking", scopes: ["global"] }));
  for (const [label, outcome] of Object.entries({ ...results, "search after it": after })) {
    console.log(`${label}: ${outcome}`);
  }
  return { ...results, after };
}

if (process.argv[1] === import.meta.filename) await main();
