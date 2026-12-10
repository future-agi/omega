import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./truth-tiers.ts";

test("only a promote event whose decision names the event and allows promotion makes it durable", async (t) => {
  t.mock.method(console, "log", () => {});
  const { tiers, refusals, view } = await main();
  assert.deepEqual(tiers, {
    "The customer paid invoice 1182 on 3 March.": "unverified",
    "Invoices are due in 30 days.": "durable",
    "Late fees are waived in March.": "unverified"
  });
  assert.deepEqual(refusals, {
    "decision about another event": "MEV_PROMOTION_SUBJECT_MISMATCH",
    "a needs_human decision": "MEV_DECISION_NOT_PROMOTING"
  });
  // The view hides only unpromoted claims; an observation is shown, labelled with its tier.
  assert.deepEqual(view.entries.map((entry) => [entry.text, entry.tier]), [
    ["The customer paid invoice 1182 on 3 March.", "unverified"],
    ["Invoices are due in 30 days.", "durable"]
  ]);
  assert.ok(view.entries[1]?.promotionDecisionId);
});
