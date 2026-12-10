// indexPrefix is lowercased into the two index names; a prefix the server would reject is refused
// at open, before any index exists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./index-prefix.ts";

test("Acme_Memory becomes acme_memory_records; a space is refused", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  const { records, refused } = await main({ url: server.url });
  assert.deepEqual(records.map((record) => record.content), ["Acme closes its books on the 5th."]);
  assert.deepEqual([...server.indices.keys()], ["acme_memory_records", "acme_memory_vectors"]);
  assert.match(refused, /must match \[a-z0-9\]\[a-z0-9_-\]\* once lowercased/);
});
