// Each prefix gets its own `<Prefix>Records` and `<Prefix>Vectors` classes, with the first letter
// uppercased as Weaviate would; each store lists only its own records; a prefix Weaviate would
// refuse is refused at `open`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWeaviateStandIn } from "../../weaviate-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./class-prefix.ts";

test("classPrefix separates tenants and is normalised", async () => {
  const weaviate = createWeaviateStandIn();
  const { result } = await withServed("http://127.0.0.1:8080", (m, p, b) => weaviate.handle(m, p, b), () =>
    main({ url: "http://127.0.0.1:8080" })
  );
  assert.deepEqual(result.seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...weaviate.classes.keys()].sort(), ["AcmeRecords", "AcmeVectors", "GlobexRecords", "GlobexVectors"]);
  assert.match(result.refused, /weaviate class prefix "acme-memory" must match \[A-Za-z\]\[A-Za-z0-9_\]\*/);
});
