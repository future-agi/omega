// ExpiredPurgeOptions: plan and run a purge of expired operational lessons.
import {
  InMemoryMemoryStore,
  planExpiredPurge,
  purgeExpired,
  recordOperationalLesson
} from "@omega/memory";

const DAY = 24 * 60 * 60 * 1000;
const at = (iso: string) => () => Date.parse(iso);

export async function main() {
  const store = new InMemoryMemoryStore();
  const start = Date.parse("2026-09-01T00:00:00.000Z");
  const lesson = (content: string, writtenAt: number) => recordOperationalLesson(store, {
    content, tags: [], importance: 0.8, agentId: "agent-1", now: () => writtenAt
  });
  await lesson("AVOID: git push --force on main.", start); // expires 15 September
  await lesson("AVOID: rm -rf in the build cache.", start + 10 * DAY); // expires 25 September
  await store.put({ scope: "session", sessionId: "s-1", content: "Visitor badge 17.", tags: [],
    importance: 0.3, metadata: { expiresAt: "2026-09-02T00:00:00.000Z" } }); // (1)

  const september = await planExpiredPurge(store, { now: at("2026-09-20") }); // (2)
  const october = await planExpiredPurge(store, { now: at("2026-10-01") });
  const capped = await planExpiredPurge(store, { now: at("2026-10-01"), limit: 1 }); // (3)
  const none = await planExpiredPurge(store, { now: at("2026-10-01"), protocols: [] }); // (4)
  const rehearsal = await purgeExpired(store, { now: at("2026-10-01") }); // (5)
  const run = await purgeExpired(store, { now: at("2026-10-01"), apply: true });

  console.log(`20 September: ${september.candidates.length} expired, ` +
    `${september.liveInScope} live, ${september.inspected} records`);
  console.log(`1 October: ${october.candidates.length} expired; ` +
    `limit 1: ${capped.candidates.length}, truncated ${capped.truncated}; ` +
    `protocols []: ${none.candidates.length}`);
  console.log(`without apply: deleted ${rehearsal.deleted}; with apply: deleted ${run.deleted}`);
  console.log(`left: ${(await store.list()).map((r) => r.content).join(" | ")}`);
  return { september, october, capped, none, rehearsal, run };
}

if (process.argv[1] === import.meta.filename) await main();
