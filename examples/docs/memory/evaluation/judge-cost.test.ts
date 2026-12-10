// The estimate counts every prompt times every run; a ceiling above it allows the run and one below
// refuses it before anything is spent. An unknown model without explicit rates cannot be priced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCostCeiling, priceFor } from "@omega/memory/eval";
import { main } from "./judge-cost.ts";

test("judge cost estimate and ceiling", async () => {
  const estimate = await main();
  assert.equal(estimate.calls, 600);
  assert.equal(estimate.outputTokens, 600 * 64);
  assert.equal(estimate.usd.toFixed(2), "1.27");
  assert.equal(assertCostCeiling(estimate, 5), estimate);
  assert.throws(() => assertCostCeiling(estimate, 1), /exceeds the ceiling \$1\.00 and nothing has been spent/);
  assert.throws(() => priceFor("my-judge-model"), /No price is known for model "my-judge-model"/);
});
