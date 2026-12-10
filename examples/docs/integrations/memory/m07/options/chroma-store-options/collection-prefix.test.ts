// Each prefix gets its own `<prefix>_records` and `<prefix>_vectors`, and each store lists only its
// own records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createChromaStandIn } from "../../chroma-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./collection-prefix.ts";

test("collectionPrefix separates tenants on one server", async () => {
  const chroma = createChromaStandIn();
  const { result } = await withServed("http://127.0.0.1:8000", (m, p, b) => chroma.handle(m, p, b), () =>
    main({ url: "http://127.0.0.1:8000" })
  );
  assert.deepEqual(result, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...chroma.collections.values()].map((collection) => collection.name).sort(), [
    "acme_memory_records",
    "acme_memory_vectors",
    "globex_memory_records",
    "globex_memory_vectors"
  ]);
});
