import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, MEMORY_QUARANTINE_MAX_IMPORTANCE, memoryQuarantineVerdict } from "@omega/memory";
import { main } from "./quarantine.ts";

test("a quarantined record is kept but withheld from recall until a query asks for it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { record, recalled, inspected, verdict } = await main();

  assert.deepEqual(verdict, {
    quarantined: true,
    reason: "needs_review",
    status: "distilled",
    release: verdict.release
  });
  assert.equal(record.importance, MEMORY_QUARANTINE_MAX_IMPORTANCE);
  assert.equal(recalled.length, 0);
  assert.deepEqual(inspected.map((hit) => hit.record.id), [record.id]);
  assert.equal(log.mock.calls[0]?.arguments[0], "quarantined: true, importance: 0.2");
});

test("the store does not clamp importance itself: the writer must", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({
    scope: "workspace", workspaceId: "acme", content: "x", tags: [], importance: 0.9,
    metadata: { omegaQuarantine: memoryQuarantineVerdict({ reason: "needs_review" }) }
  });
  assert.equal(record.importance, 0.9);
  assert.equal("status" in (record.metadata?.omegaQuarantine as object), false, "status is omitted when not given");
});
