// Each prefix writes to its own `<prefix>_records` namespace, and each store lists only its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeUpstashVectorIndex } from "../../../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./namespace-prefix.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";

test("namespacePrefix separates tenants inside one index", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const { result, calls } = await withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), () =>
    main({ url: INDEX_URL, token: "docs-example-token" })
  );
  assert.deepEqual(result, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  const upserts = calls.filter((call) => call.path.startsWith("/upsert/")).map((call) => call.path);
  assert.deepEqual(upserts, ["/upsert/acme_memory_records", "/upsert/globex_memory_records"]);
  assert.deepEqual([...index.namespaces.keys()].sort(), ["acme_memory_records", "globex_memory_records"]);
});
