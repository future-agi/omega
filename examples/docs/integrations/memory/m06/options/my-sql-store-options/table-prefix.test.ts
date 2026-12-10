// Each prefix owns two tables; each store lists only its own records; a hyphen is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { main } from "./table-prefix.ts";

test("tablePrefix separates tenants inside one database", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  const { seen, refused } = await main({ port: server.port, database: "omega" });
  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.ok(server.statements.some((statement) => statement.includes("`globex_vectors`")));
  assert.match(refused, /tablePrefix must match \/\^\[A-Za-z0-9_\]\{1,48\}\$\//);
});
