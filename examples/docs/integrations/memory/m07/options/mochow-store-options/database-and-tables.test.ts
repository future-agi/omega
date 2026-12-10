// Each prefix reads and writes its own pair of tables; an empty `database` is refused before any
// request, and a prefix whose tables do not exist fails at `open`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MOCHOW_URL, mochowDatabase } from "../../mochow-tables.ts";
import { withServed } from "../../wire.ts";
import { main } from "./database-and-tables.ts";

test("database and tablePrefix", async () => {
  const database = mochowDatabase("omega", ["acme_memory", "globex_memory"]);
  const { result, calls } = await withServed(MOCHOW_URL, (method, path, body) => database.request(method, path, body), () =>
    main({ baseUrl: MOCHOW_URL, account: "root", apiKey: "docs-example-key" })
  );
  assert.deepEqual(result.seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.equal(database.rows("acme_memory_records").size, 1);
  assert.equal(database.rows("globex_memory_records").size, 1);
  assert.equal(result.refused.noDatabase, "mochow: database is required — this driver never creates one");
  assert.match(result.refused.noTables, /no table named initech_memory_records/);
  assert.ok(calls.every((call) => (call.body as { database: string }).database === "omega"));
});
