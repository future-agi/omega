// indexPrefix is lowercased into the index names, by the Elasticsearch store's rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main } from "./index-prefix.ts";

test("Support-Bot becomes support-bot_records and support-bot_vectors", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch" });
  t.after(() => server.close());
  const records = await main({ url: server.url });
  assert.deepEqual(records.map((record) => record.content), ["Refunds are processed within five days."]);
  assert.deepEqual([...server.indices.keys()], ["support-bot_records", "support-bot_vectors"]);
});
