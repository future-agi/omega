// Each prefix gets its own `<prefix>Record` and `<prefix>Vector` node tables in the one database,
// each store lists only its own records, and a prefix that is not an identifier makes `open` reject
// before the store sends any statement.
import assert from "node:assert/strict";
import { test } from "node:test";
import { databases, statements } from "../../stand-ins-kuzu-local.ts";
import { standInKuzu } from "../../stand-ins-optional-package.ts";
import { main } from "./table-prefix.ts";

standInKuzu();

test("tablePrefix gives each tenant its own tables in one database", async () => {
  const { seen, refused } = await main("./omega-kuzu-tenants");

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  const tables = databases.get("./omega-kuzu-tenants")!;
  assert.deepEqual([...tables.keys()], ["AcmeRecord", "AcmeVector", "GlobexRecord", "GlobexVector"]);
  assert.equal(tables.get("AcmeRecord")!.rows.size, 1);
  assert.equal(tables.get("GlobexRecord")!.rows.size, 1);
  assert.equal(
    refused,
    'kuzu table prefix "acme-memory" must match [A-Za-z_][A-Za-z0-9_]* — it is an identifier, not a parameter'
  );
  assert.ok(statements.every((statement) => !statement.includes("acme-memory")), "the bad prefix sent nothing");
});
