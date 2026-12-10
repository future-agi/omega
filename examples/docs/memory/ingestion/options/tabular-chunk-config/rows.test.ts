import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rows.ts";

test("a small target gives one row per chunk; a large one packs rows under one header", async () => {
  assert.deepEqual(await main(), {
    oneRowEach: [
      "sku: A-1 | site: Porto | units: 40",
      "sku: A-2 | site: Porto | units: 12",
      "sku: A-3 | site: Lyon | units: 7"
    ],
    packed: [
      "columns: sku, site, units\nrows: 1-3 of 3\n" +
        "sku: A-1 | site: Porto | units: 40\nsku: A-2 | site: Porto | units: 12\nsku: A-3 | site: Lyon | units: 7"
    ]
  });
});
