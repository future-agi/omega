// Each prefix gets its own two node tables, each store lists only its own records, dropTables()
// removes one tenant's tables, and a prefix that is not an identifier is refused before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { kuzuStandIn } from "../../stand-ins-kuzu.ts";
import { main } from "./table-prefix.ts";

test("tablePrefix gives each tenant its own tables", async () => {
  const server = kuzuStandIn();
  const { seen, refused } = await withGlobalFetch(server.fetch, () => main());

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...server.tables.keys()], ["acme_memory_records", "acme_memory_vectors"]);
  assert.match(refused, /kuzu table prefix must match \[A-Za-z_\]\[A-Za-z0-9_\]\*/);
  assert.ok(server.requests.every((request) => !request.query.includes("acme-memory")), "the bad prefix sent nothing");
});
