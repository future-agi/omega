// Each prefix creates its own `<prefix>_records` and `<prefix>_vectors`, and each store lists only
// its own records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createQdrantStandIn } from "../../qdrant-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./collection-prefix.ts";

test("collectionPrefix separates tenants on one server", async () => {
  const qdrant = createQdrantStandIn();
  const { result } = await withServed("http://127.0.0.1:6333", (m, p, b) => qdrant.handle(m, p, b), () =>
    main({ url: "http://127.0.0.1:6333" })
  );
  assert.deepEqual(result, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...qdrant.collections.keys()].sort(), [
    "acme_memory_records",
    "acme_memory_vectors",
    "globex_memory_records",
    "globex_memory_vectors"
  ]);
});
