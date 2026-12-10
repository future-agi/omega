// Each prefix creates its own `<prefix>_records` and `<prefix>_vectors`; each store lists only its
// own records; `dropCollections()` removes one prefix's two collections and nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMilvusStandIn } from "../../milvus-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./collection-prefix.ts";

test("collectionPrefix separates tenants on one server", async () => {
  const milvus = createMilvusStandIn();
  const { result } = await withServed("http://127.0.0.1:19530", (m, p, b) => milvus.handle(m, p, b), () =>
    main({ url: "http://127.0.0.1:19530" })
  );
  assert.deepEqual(result, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...milvus.collections.keys()].sort(), ["globex_memory_records", "globex_memory_vectors"]);
});
