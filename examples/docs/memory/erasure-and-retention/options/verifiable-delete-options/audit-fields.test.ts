import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiablyDeleteMemory, InMemoryMemoryStore } from "@omega/memory";
import { main } from "./audit-fields.ts";

test("reason, requestedBy and now are copied onto the receipt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const receipt = await main();

  assert.equal(receipt.reason, "Erasure request, ticket PRIV-2291");
  assert.equal(receipt.requestedBy, "privacy@example.com");
  assert.equal(receipt.deletedAt, "2026-09-25T10:00:00.000Z");
  assert.deepEqual(log.mock.calls.slice(0, 3).map((call) => call.arguments[0]), [
    "reason: Erasure request, ticket PRIV-2291",
    "requestedBy: privacy@example.com",
    "deletedAt: 2026-09-25T10:00:00.000Z"
  ]);
  // An InMemoryMemoryStore has no data key, so the receipt carries no contentSha256 and the summary shows no sha256= part.
  assert.equal(receipt.contentSha256, undefined);
  assert.equal(log.mock.calls[3]?.arguments[0], "memory <id> erased · links cascaded=0 · audit redacted=1 · verified ✓");
});

test("when reason and requestedBy are omitted the receipt has neither field", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({ scope: "user", ownerId: "bob", content: "x", tags: [], importance: 0.5 });
  const receipt = await verifiablyDeleteMemory(store, record.id);
  assert.equal("reason" in receipt, false);
  assert.equal("requestedBy" in receipt, false);
  assert.ok(!Number.isNaN(Date.parse(receipt.deletedAt)), "deletedAt defaults to the wall clock");
});
