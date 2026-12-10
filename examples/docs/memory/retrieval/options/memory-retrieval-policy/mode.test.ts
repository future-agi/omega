// keyword: 2 per matched word + importance + recency. hybrid: 1.6 per word + the exact-phrase 1.5
// + importance x 1 + recency x 0.5 + usage decay 0.1. exact: only the record holding the literal phrase.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mode.ts";

test("mode changes how records are matched and scored", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.deepEqual(ranked.keyword, [
    "5.90  Invoices above 50,000 USD need a second signature.",
    "3.50  Signature cards are kept in the finance office."
  ]);
  assert.deepEqual(ranked.hybrid, [
    "6.20  Invoices above 50,000 USD need a second signature.",
    "2.70  Signature cards are kept in the finance office."
  ]);
  assert.deepEqual(ranked.exact, ["3.40  Invoices above 50,000 USD need a second signature."]);
});
