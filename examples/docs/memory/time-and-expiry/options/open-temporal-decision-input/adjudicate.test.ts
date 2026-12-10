import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./adjudicate.ts";

test("adjudicateTemporalWrite closes a clean succession itself and queues everything else", async (t) => {
  t.mock.method(console, "log", () => {});
  const { clean, weaker, refusals } = await main();
  assert.equal(clean.decision.status, "resolved");
  assert.equal(clean.decision.resolution?.by, "system");
  assert.equal(clean.decision.resolution?.verdict, "accept-incoming");
  assert.equal(clean.plan?.heldEnvelope.supersededBy, "hours-8am");
  assert.equal(clean.decision.subjectKey, "office.opening-hours");
  assert.equal(clean.decision.heldSummary, "opens 9am");
  assert.equal(weaker.decision.status, "open");
  assert.equal(weaker.decision.requiredAuthority, "operator");
  assert.equal(weaker.plan, undefined, "nothing is written while a person has to decide");
  assert.deepEqual(refusals, {
    "empty scopeKey": "MTEMP_INVALID_CONFIG",
    "same fact twice": "MTEMP_INVALID_CONFIG",
    "bad openedAt": "MTEMP_INVALID_TIMESTAMP"
  });
});
