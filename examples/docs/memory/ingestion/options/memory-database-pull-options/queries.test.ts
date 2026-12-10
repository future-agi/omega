import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./queries.ts";

test("each query becomes one document named after the query; the client's dialect names the source", async () => {
  assert.deepEqual(await main(), {
    pullerId: "database:postgres",
    documents: [
      "erp::erp.vendors <- postgres://erp/erp.vendors",
      "erp::erp.warehouses <- postgres://erp/erp.warehouses"
    ]
  });
});
