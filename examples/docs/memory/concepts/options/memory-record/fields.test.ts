// The store assigns the id and both timestamps; the tag makes the card record match "billing"; kinds
// admits only the procedural record; the expired promo is never returned, though list() still has it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./fields.ts";

test("record fields do what the page says", async () => {
  const { assigned, billing, procedural } = await main();
  assert.match(assigned.id, /^mem_[0-9a-f-]{36}$/);
  assert.equal(assigned.createdAt, assigned.updatedAt);
  assert.ok(!Number.isNaN(Date.parse(assigned.createdAt)));
  assert.deepEqual([...billing].sort(), ["Card payments settle in two days.", "Refund billing errors within one day."]);
  assert.deepEqual(procedural, ["Refund billing errors within one day."]);
});

test("an expired record is skipped by search but still listed", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "global", content: "Promo code WINTER10.", tags: [], importance: 0.5, metadata: { expiresAt: "2025-01-01T00:00:00.000Z" } });
  assert.equal((await store.search({ text: "promo code", scopes: ["global"] })).length, 0);
  assert.equal((await store.list()).length, 1);
});
