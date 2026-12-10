// Each prefix gets its own pair of tables, and each store lists only its own records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./table-prefix.ts";

test("tablePrefix separates tenants inside one database", async () => {
  const client = pgStandIn();
  assert.deepEqual(await main(client), {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...client.records.keys()], ["acme_memory_records", "globex_memory_records"]);
  assert.ok(client.statements.some((statement) => statement.sql.includes("CREATE TABLE IF NOT EXISTS globex_memory_vectors")));
});
