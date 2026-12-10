// How-to: expire stale facts. A promotion that ends on a date, a refund rule that changed, a
// question about what memory said before the change, and a purge of what has expired.
import {
  createBitemporalEnvelope,
  InMemoryMemoryStore,
  memoryRecordTtlExpired,
  planExpiredPurge,
  purgeExpired,
  recordOperationalLesson
} from "@omega/memory";

const ACME = { scope: "workspace", workspaceId: "acme" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string, metadata = {}) =>
    store.put({ ...ACME, content, tags: ["policy"], importance: 0.8, metadata });

  await put("Promo code SPRING26 takes 10% off every order.", {
    expiresAt: "2026-05-31T23:59:59.000Z" // (1)
  });

  const old = await put("Refunds are accepted within 30 days of delivery.");
  const current = await put("Refunds are accepted within 14 days of delivery.");
  await store.applyTemporalEnvelope(old.id, createBitemporalEnvelope({
    validFrom: "2025-01-01", validTo: "2026-03-01", // (1)
    recordedAt: "2025-01-01", invalidatedAt: "2026-03-01", supersededBy: current.id // (2)
  }));
  await store.applyTemporalEnvelope(current.id, createBitemporalEnvelope({
    validFrom: "2026-03-01", recordedAt: "2026-03-01", supersedes: old.id
  }));

  const ask = async (validTime?: string) => {
    const hits = await store.search({
      ...ACME, scopes: ["workspace"], text: "refunds promo code",
      ...(validTime !== undefined ? { asOf: { validTime } } : {}) // (1)
    });
    return hits.map((hit) => hit.record.content).join(" | ");
  };
  console.log(`today: ${await ask()}`);
  console.log(`on 2026-01-15: ${await ask("2026-01-15")}`);

  await recordOperationalLesson(store, {
    content: "AVOID: `export_report` FAILED with `503 Service Unavailable`.",
    tags: [], importance: 0.9, agentId: "reporter",
    now: () => Date.now() - 20 * DAY_MS // (1)
  });
  await recordOperationalLesson(store, {
    content: "AVOID: `send_invoice` FAILED without a purchase order number.",
    tags: [], importance: 0.9, agentId: "reporter"
  });

  const plan = await planExpiredPurge(store);
  const purged = await purgeExpired(store, { apply: true }); // (1)
  console.log(`lessons: ${plan.candidates.length} expired, ${plan.liveInScope} live, ` +
    `purged ${purged.deleted}`);
  let deletedFacts = 0;
  for (const record of await store.list()) {
    if (memoryRecordTtlExpired(record.metadata, Date.now())) { // (2)
      if (await store.delete(record.id)) deletedFacts += 1;
    }
  }
  const left = (await store.list()).length;
  console.log(`expired facts deleted: ${deletedFacts}; records left: ${left}`);
  return { store, plan, purged, ids: { old: old.id, current: current.id } };
}

if (process.argv[1] === import.meta.filename) await main();
