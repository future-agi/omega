// The how-to's outcome: an expired fact is withheld at every instant, a superseded fact is withheld
// today and in view on a past date, a lesson expires after 14 days, and purgeExpired removes expired
// lessons only (the expired promo survives it until the TTL filter deletes it).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InMemoryMemoryStore,
  memoryAdmissionVerdict,
  purgeExpired,
  recordOperationalLesson
} from "@omega/memory";
import { main } from "./expire-stale-facts.ts";

test("the page's output: today, a past date, the purge and the TTL sweep", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "today: Refunds are accepted within 14 days of delivery.",
    "on 2026-01-15: Refunds are accepted within 30 days of delivery.",
    "lessons: 1 expired, 1 live, purged 1",
    "expired facts deleted: 1; records left: 3"
  ]);
});

test("an expired fact is withheld by the expired gate, even on a date before it expired", async () => {
  const store = new InMemoryMemoryStore();
  const promo = await store.put({
    scope: "global", content: "Promo code SPRING26 takes 10% off every order.", tags: [],
    importance: 0.8, metadata: { expiresAt: "2026-05-31T23:59:59.000Z" }
  });
  const query = { text: "promo code", scopes: ["global" as const] };
  assert.equal(memoryAdmissionVerdict(promo, query).gate, "expired");
  assert.deepEqual(await store.search({ ...query, asOf: { validTime: "2026-04-01" } }), []);
  assert.equal((await store.list()).length, 1, "expiry hides the record; it stays stored");
});

test("without the envelopes both refund rules are recalled today", async (t) => {
  t.mock.method(console, "log", () => {});
  const { store, ids } = await main();
  const [old] = (await store.list()).filter((record) => record.id === ids.old);
  const verdict = memoryAdmissionVerdict(old!, { text: "refunds", scopes: ["workspace"], workspaceId: "acme" });
  assert.equal(verdict.gate, "temporal_out_of_view");
  assert.match(verdict.detail ?? "", /no-longer-valid/);

  const plain = new InMemoryMemoryStore();
  for (const content of ["Refunds are accepted within 30 days of delivery.", "Refunds are accepted within 14 days of delivery."]) {
    await plain.put({ scope: "global", content, tags: [], importance: 0.8 });
  }
  assert.equal((await plain.search({ text: "refunds", scopes: ["global"] })).length, 2);
});

test("a lesson lands in agent scope at half importance and expires 14 days out", async () => {
  const store = new InMemoryMemoryStore();
  const now = Date.parse("2026-09-01T00:00:00.000Z");
  const result = await recordOperationalLesson(store, {
    content: "AVOID: `send_invoice` FAILED without a purchase order number.",
    tags: [], importance: 0.9, agentId: "reporter", now: () => now
  });
  assert.equal(result.outcome, "stored");
  assert.equal(result.record.scope, "agent");
  assert.equal(result.record.importance, 0.45);
  assert.equal(result.expiresAt, "2026-09-15T00:00:00.000Z");
  const again = await recordOperationalLesson(store, {
    content: "AVOID: `send_invoice` FAILED without a purchase order number.",
    tags: [], importance: 0.9, agentId: "reporter", now: () => now
  });
  assert.equal(again.outcome, "refreshed");
  assert.equal(again.occurrences, 2);
  assert.equal((await store.list()).length, 1, "an identical lesson refreshes, it does not add a copy");
});

test("purgeExpired without apply deletes nothing, and never touches plain expired facts", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "global", content: "Old promo.", tags: [], importance: 0.5, metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } });
  await recordOperationalLesson(store, { content: "AVOID: x", tags: [], importance: 0.9, agentId: "a", now: () => 0 });
  const dryRun = await purgeExpired(store);
  assert.equal(dryRun.applied, false);
  assert.equal(dryRun.deleted, 0);
  assert.equal(dryRun.candidates.length, 1);
  const applied = await purgeExpired(store, { apply: true });
  assert.equal(applied.deleted, 1);
  assert.deepEqual((await store.list()).map((record) => record.content), ["Old promo."]);
});

test("transactionTime: a fact learned late is out of view on the past date until you ask as of now", async () => {
  const { createBitemporalEnvelope } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  const late = await store.put({ scope: "global", content: "Refunds are accepted within 45 days.", tags: [], importance: 0.8 });
  await store.applyTemporalEnvelope(late.id, createBitemporalEnvelope({ validFrom: "2025-01-01", recordedAt: "2026-03-01" }));
  const ask = (asOf: { validTime: string; transactionTime?: string }) =>
    store.search({ text: "refunds", scopes: ["global"], asOf });
  const then = await ask({ validTime: "2026-01-15" });
  assert.deepEqual(then, []);
  const now = await ask({ validTime: "2026-01-15", transactionTime: new Date().toISOString() });
  assert.equal(now.length, 1);
  assert.equal(now[0]!.temporal?.reason, "visible");
});

test("with transactionTime now, the past date still returns the 30-day rule that held then", async (t) => {
  t.mock.method(console, "log", () => {});
  const { store } = await main();
  const hits = await store.search({
    text: "refunds", scopes: ["workspace"], workspaceId: "acme",
    asOf: { validTime: "2026-01-15", transactionTime: new Date().toISOString() }
  });
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Refunds are accepted within 30 days of delivery."]);
});
