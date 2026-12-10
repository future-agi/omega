import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./parse.ts";

test("delimiter forces the separator and tableName names the rows; a wrong delimiter shears them", async () => {
  assert.deepEqual(await main(), {
    sniffed: ["q3-export row 1", "q3-export row 2"],
    sniffedFormat: "delimited(|)",
    named: [
      "revenue by region row 1: region: EU\nrevenue: 4,100",
      "revenue by region row 2: region: US\nrevenue: 5,200"
    ],
    wrong: "region|revenue: EU|4\ncolumn_2: 100"
  });
});
