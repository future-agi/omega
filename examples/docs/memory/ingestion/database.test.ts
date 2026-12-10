import assert from "node:assert/strict";
import { test } from "node:test";
import { databasePuller, nodeSqliteClient } from "@omega/memory";
import { erpDatabase, main } from "./database.ts";

test("one record per row, keyed, with the excluded column gone and nulls omitted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const receipt = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "erp.supplier_contracts row 1 [supplier_id=S-100]: supplier_id: S-100 | name: Tejo Pulp | owner: Dana Reyes | renews_on: 2027-03-31",
    "erp.supplier_contracts row 2 [supplier_id=S-200]: supplier_id: S-200 | name: Ebro Fibres | owner: Eli Moreau | renews_on: 2026-11-30",
    'erp.supplier_contracts: 2 null/empty cell(s) were omitted rather than rendered as the word "null".'
  ]);
  const document = receipt.documents[0]!;
  assert.equal(document.documentId, "erp::erp.supplier_contracts");
  assert.equal(document.sourceUri, "sqlite://erp/erp.supplier_contracts");
  assert.equal(receipt.sourceKind, "database");
  assert.ok(!JSON.stringify(receipt).includes("tok_1"));
});

test("a feed with no queries is refused; nothing runs until pull()", async () => {
  assert.throws(() => databasePuller({ client: nodeSqliteClient(erpDatabase()), queries: [] }), {
    code: "MEMING_INVALID_DOCUMENT"
  });
});
