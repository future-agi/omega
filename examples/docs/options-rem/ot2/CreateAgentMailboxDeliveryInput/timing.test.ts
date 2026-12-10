// availableAt hides a delivery from claims until then; expiresAt hides it from lists and claims from
// then on, while its status stays queued; expectedResponseBy and requiresAck change neither claims nor
// acknowledgements.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./timing.ts";

test("when a delivery can be claimed", async () => {
  const result = await main();
  assert.deepEqual(result.listed, {
    "09:30 available": "noted (queued), brief (queued)",
    "09:50 all": "later (queued), noted (queued)",
    "09:50 includeExpired": "later (queued), noted (queued), brief (queued)",
    "10:00 available": "later (queued), noted (queued)"
  });
  assert.deepEqual(result.claims, ["09:50 noted", "09:50 nothing", "10:00 later"]);
  assert.deepEqual(result.noted, { requiresAck: false, late: "acknowledged" });
});

test("an expired delivery's sequence is handed out again, and snapshot leaves it out", async () => {
  const { InMemoryAgentMailboxStore } = await import("@omega/core");
  const store = new InMemoryAgentMailboxStore();
  const at = "2026-09-25T09:00:00.000Z";
  const lead = { id: "agent:lead" };
  const session = await store.saveSession({ objective: "x", participants: [{ endpoint: lead, role: "main" }], createdAt: at });
  const send = (id: string, expiresAt?: string) => store.appendDelivery({ sessionId: session.id, createdAt: at,
    ...(expiresAt ? { expiresAt } : {}),
    message: { id, timestamp: at, from: lead, to: { id: "agent:worker" }, intent: "request", content: id } });
  const first = await send("first");
  const expired = await send("expired", "2026-09-25T09:30:00.000Z");
  const next = await send("next");
  assert.deepEqual([first.sequence, expired.sequence, next.sequence], [1, 2, 2]);
  const snapshot = await store.snapshot(session.id);
  assert.deepEqual(snapshot.deliveries.map((delivery) => delivery.message.id), ["first", "next"]);
});
