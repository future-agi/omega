// The example runs as written, through the store's own fetch transport and service-account sign-in,
// against the in-process fake of the Vertex AI Vector Search API that the store's conformance kit
// uses (CI calls no Google service). The key file is exchanged for a token at Google's token
// endpoint, writes go to the index on the regional control plane, reads go to the deployed endpoint,
// and each record is stored as its exact JSON in datapoint metadata.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./vertex-vector-search.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn, writeTestServiceAccount } from "./stand-ins-saas.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example signs in with the key file and finds the invoice rule", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-vertex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = t.mock.method(console, "log", () => {});
  const vertex = vertexVectorSearchStandIn();
  const hits = await withGlobalFetch(vertex.fetch, () => main(writeTestServiceAccount(dir), vertexIndexFor(vertex.service)));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/vertex-vector-search.md", "examples/docs/integrations/memory/m08/vertex-vector-search.ts"), "prints what the page shows");

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.50 Invoices above 50,000 USD need a second signature."
  ]);
  assert.equal(vertex.tokenRequests.length, 1, "one token exchange, then the cached token");
  const apiRequests = vertex.seen.filter((request) => !request.url.startsWith("https://oauth2.googleapis.com"));
  assert.ok(apiRequests.every((request) => request.headers.authorization === "Bearer ya29.token-for-tests"));
  const writes = apiRequests.filter((request) => request.url.endsWith(":upsertDatapoints"));
  assert.ok(writes.every((request) => request.url.startsWith("https://us-central1-aiplatform.googleapis.com/v1/projects/fake/")));
  const records = [...vertex.service.datapoints.values()].filter((point) => typeof point.embeddingMetadata.record === "string");
  assert.equal(records.length, 2);
  for (const point of records) {
    const text = String(point.embeddingMetadata.record);
    assert.equal(text, JSON.stringify(JSON.parse(text)));
  }
});
