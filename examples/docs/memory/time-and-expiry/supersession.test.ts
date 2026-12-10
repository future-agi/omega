import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./supersession.ts";

test("only a clean succession from an equal or stronger source closes automatically", async (t) => {
  t.mock.method(console, "log", () => {});
  const { classes, refused, plan, gap } = await main();
  assert.deepEqual(classes, {
    "later, as trusted": "succession, automatic",
    "later, less trusted": "succession, operator",
    "earlier start": "retroactive-correction, operator"
  });
  assert.equal(refused, "MTEMP_NOT_SUCCESSION", "overlapping bounded intervals are a conflict, never planned");
  assert.equal(plan.heldEnvelope.validTo, plan.incomingEnvelope.validFrom, "half-open: the held fact ends where the next starts");
  assert.equal(plan.heldEnvelope.invalidatedAt, plan.incomingEnvelope.recordedAt);
  assert.equal(plan.heldEnvelope.supersededBy, "limit-12k");
  assert.equal(plan.incomingEnvelope.supersedes, "limit-5k");
  assert.equal(gap, undefined);
});
