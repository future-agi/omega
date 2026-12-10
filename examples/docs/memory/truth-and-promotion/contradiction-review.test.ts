import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./contradiction-review.ts";

test("record-store contradictions need a person; temporal decisions refuse only the system principal", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    "record-store conflict, agent": "memory_review_requires_human",
    "record-store conflict, person": "accepted",
    "temporal retroactive-correction, system": "MTEMP_DECISION_UNRESOLVED",
    "temporal retroactive-correction, ops-bot": "accepted"
  });
});
