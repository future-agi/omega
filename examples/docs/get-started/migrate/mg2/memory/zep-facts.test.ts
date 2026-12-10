// Zep's four timestamps -> the bi-temporal envelope: the fact that stopped holding is withheld now and
// recalled for a date inside its valid interval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { importZepFacts, main } from "./zep-facts.ts";

test("now returns the current fact; June 2025 returns the one that held then", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { now, mid2025 } = await main();
  assert.deepEqual(now, ["Robbie works at Globex."]);
  assert.deepEqual(mid2025, ["Robbie works at Acme."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "now: Robbie works at Globex.",
    "true in June 2025: Robbie works at Acme."
  ]);
});

test("the envelope keeps all four of Zep's times", async () => {
  const store = new InMemoryMemoryStore();
  await importZepFacts([{
    uuid: "e1", fact: "Robbie works at Acme.",
    valid_at: "2024-02-01T00:00:00Z", invalid_at: "2026-01-31T00:00:00Z",
    created_at: "2024-02-03T00:00:00Z", expired_at: "2026-02-02T00:00:00Z"
  }], "robbie", store);
  const [record] = await store.list("user");
  const envelope = JSON.stringify(record!.metadata);
  for (const time of ["2024-02-01", "2026-01-31", "2024-02-03", "2026-02-02"]) {
    assert.ok(envelope.includes(time), `the envelope keeps ${time}`);
  }
  assert.equal(record!.metadata?.originalId, "e1");
});
