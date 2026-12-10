import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./source.ts";

test("a CSV becomes one record per row, and a recall cites the row", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const receipt = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "tabular: 2 rows, 1 dropped",
    "vendor_id: V-200 | vendor: Ebro Fibres, S.L. | city: Zaragoza | annual_value: 51000",
    "from file:///data/vendors.csv, vendors row 2"
  ]);
  assert.equal(receipt.sourceFormat, "csv");
  assert.equal(receipt.formatEvidence, "declared");
  assert.equal(receipt.chunkCount, 2);
});
