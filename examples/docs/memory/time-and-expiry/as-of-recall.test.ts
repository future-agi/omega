import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./as-of-recall.ts";

test("as-of recall answers what held and what was believed at an instant", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [now, june2025, june2026, beliefFeb2026] = await main();

  assert.deepEqual(now, ["The approval limit is 12,000 USD."]);
  assert.deepEqual(june2025, ["The approval limit is 5,000 USD."]);
  assert.deepEqual(june2026, ["The approval limit is 12,000 USD."]);
  // In February 2026 the new limit already held, but the store had not learned it yet.
  assert.deepEqual(beliefFeb2026, ["The approval limit is 5,000 USD."]);
  assert.equal(log.mock.calls.length, 4);
});
