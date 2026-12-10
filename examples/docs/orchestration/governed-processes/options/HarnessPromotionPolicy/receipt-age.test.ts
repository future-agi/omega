// maxReceiptAgeMs rejects a receipt that is older than the limit when the decision is made. The
// decision uses the harness clock, so a clock that lags the wall clock still promotes; a clock that
// moves two minutes between receipt and decision ages the receipt past the limit.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./receipt-age.ts";

test("receipt age is measured on the harness clock", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.fresh, "promote codes=[]");
  assert.equal(result.lagging, "promote codes=[]");
  assert.equal(result.slow, "reject codes=[stale_receipt]");
  assert.equal(result.slowNoLimit, "promote codes=[]");
});
