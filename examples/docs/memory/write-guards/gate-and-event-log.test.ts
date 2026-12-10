import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gate-and-event-log.ts";

test("guard metadata round-trips a content key, and a screened event is still unverified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { log: memory, first, second } = await main();

  assert.equal(memory.effectiveTier(first.event.id), "unverified");
  assert.equal((first.event.metadata?.memoryGuard as { contentKey: string }).contentKey, "invoices.approver");
  assert.equal(second.screened.contradictions[0]?.basis, "content-key");
  assert.equal(memory.list().length, 2, "a contradiction annotates by default; both events are appended");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first: tier unverified, verdict clean",
    "second: verdict flagged, conflicts with the first: true (content-key)"
  ]);
});
