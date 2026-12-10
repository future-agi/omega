// Time to live: metadata.expiresAt hides a record from recall once it passes; it deletes nothing.
import { InMemoryMemoryStore, memoryRecordTtlExpired } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const note = (content: string, expiresAt?: string) => store.put({
    scope: "session", sessionId: "s-1", content, tags: [], importance: 0.5,
    ...(expiresAt ? { metadata: { expiresAt } } : {}) // (1)
  });
  await note("The parking code this week is 4417.", "2026-01-01T00:00:00.000Z");
  await note("The parking code this month is 9921.", "2099-01-01T00:00:00.000Z");
  await note("Visitors sign in at reception.");

  const query = { text: "parking code", scopes: ["session" as const], sessionId: "s-1" };
  const hits = await store.search(query);
  const replay = await store.search({ ...query, asOf: { validTime: "2025-12-01" } }); // (2)
  const stored = await store.list(); // (3)
  const expired = stored.filter((r) => memoryRecordTtlExpired(r.metadata, Date.now())); // (4)

  console.log(`recalled: ${hits.map((hit) => hit.record.content).join(" | ")}`);
  console.log(`recalled as of December 2025: ${replay.length} record(s)`);
  console.log(`still stored: ${stored.length}, of which expired: ${expired.length}`);
  return { hits, replay, stored, expired };
}

if (process.argv[1] === import.meta.filename) await main();
