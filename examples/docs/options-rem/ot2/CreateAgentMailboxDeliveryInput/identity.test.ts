// Without a sequence the store numbers deliveries, so the same input appended twice is two
// deliveries; a pinned sequence makes the append repeatable; an explicit id with different content is
// a conflict; the session must exist.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("how a delivery gets its sequence and id", async () => {
  const result = await main();
  assert.equal(result.sameInputTwice.length, 2);
  assert.match(result.sameInputTwice[0]!, /^ambd-[0-9a-f]{16} #1$/);
  assert.match(result.sameInputTwice[1]!, /^ambd-[0-9a-f]{16} #2$/);
  assert.notEqual(result.sameInputTwice[0]!.split(" ")[0], result.sameInputTwice[1]!.split(" ")[0]);
  assert.deepEqual(result.pinnedSequenceTwice, { sameDelivery: true, sequence: 10 });
  assert.equal(result.named, "work-1 #20");
  assert.equal(result.conflict, "Agent mailbox delivery identity conflict for work-1");
  assert.equal(result.noSession, "Agent mailbox session not found: ambs-unknown");
  assert.equal(result.updatedAt, "2026-09-25T09:00:00.000Z", "updatedAt defaults to createdAt");
  assert.equal(result.count, 4);
});

test("a retry must repeat the sequence and createdAt: a pinned id alone is not enough", async () => {
  const { InMemoryAgentMailboxStore } = await import("@omega/core");
  const store = new InMemoryAgentMailboxStore();
  const at = "2026-09-25T09:00:00.000Z";
  const later = "2026-09-25T09:00:01.000Z";
  const lead = { id: "agent:lead" };
  const session = await store.saveSession({
    objective: "x", participants: [{ endpoint: lead, role: "main" }], createdAt: at
  });
  const message = (id: string) =>
    ({ id, timestamp: at, from: lead, to: { id: "agent:worker" }, intent: "request", content: id } as const);
  const idOnly = { sessionId: session.id, id: "work-1", createdAt: at, message: message("m1") };
  await store.appendDelivery(idOnly);
  await assert.rejects(store.appendDelivery(idOnly), /identity conflict for work-1/,
    "the retry takes the next sequence, so its content differs");
  const sequenceOnly = { sessionId: session.id, sequence: 5, message: message("m2") };
  const first = await store.appendDelivery({ ...sequenceOnly, createdAt: at });
  const retry = await store.appendDelivery({ ...sequenceOnly, createdAt: later });
  assert.notEqual(retry.id, first.id, "another createdAt is another delivery");
  assert.equal(retry.sequence, first.sequence, "two deliveries now share sequence 5");
});
