// Each prefix writes to its own `<prefix>_records` namespace, and each store lists only its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePineconeTransport } from "../../../../../../../packages/memory/src/backends/memory-pinecone-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./namespace-prefix.ts";

const HOST = "https://omega-docs-abc123.svc.aped-4627-b74a.pinecone.io";

test("namespacePrefix separates tenants inside one index", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result, calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), () =>
    main({ host: HOST, apiKey: "docs-example-key" })
  );
  assert.deepEqual(result, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  const namespaces = calls
    .filter((call) => call.path === "/vectors/upsert")
    .map((call) => (call.body as { namespace: string }).namespace);
  assert.deepEqual(namespaces, ["acme_memory_records", "globex_memory_records"]);
});
