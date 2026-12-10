// Pins the keyword row of a termSpecificity ranking: it is rebuilt from the keyword mass the ranker
// paid, so the row reconciles with nothing left unaccounted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./term-specificity-limit.ts";

test("explain reconciles a termSpecificity score", async () => {
  const row = await main();
  assert.match(row.content, /net45/);
  const keyword = row.contributions.find((term) => term.signal === "keyword");
  assert.ok(keyword !== undefined && keyword.raw !== 3, "the keyword row carries the specificity-weighted mass, not the flat count");
  assert.ok(Math.abs(row.unaccountedScore) < 1e-6);
  assert.equal(row.arithmeticReconciled, true);
});
