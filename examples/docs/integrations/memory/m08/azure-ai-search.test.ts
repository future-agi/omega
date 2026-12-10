// The example runs as written, through the store's own REST client, against the in-process fake of
// the Azure AI Search REST surface that the store's conformance kit uses (CI calls no Azure
// service). open() creates the two indexes, every request carries the api-key header and the
// pinned api-version, and each record is stored as its exact JSON.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./azure-ai-search.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { azureSearchStandIn } from "./stand-ins-saas.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example writes both indexes and finds the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const azure = azureSearchStandIn();
  const hits = await withGlobalFetch(azure.fetch, () => main("test-admin-key"));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/azure-ai-search.md", "examples/docs/integrations/memory/m08/azure-ai-search.ts"), "prints what the page shows");

  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "11.50 Invoices above 50,000 USD need a second signature."
  ]);
  assert.deepEqual(azure.service.indexNames().sort(), ["omega-memory-records", "omega-memory-vectors"]);
  assert.equal(azure.seen[0]!.method, "PUT");
  assert.equal(azure.seen[0]!.url, "https://my-service.search.windows.net/indexes('omega-memory-records')?api-version=2024-07-01");
  assert.ok(azure.seen.every((request) => request.headers["api-key"] === "test-admin-key"));

  const documents = [...azure.service.documents("omega-memory-records").values()];
  assert.equal(documents.length, 2);
  for (const document of documents) {
    const text = String(document.document);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record is one exact JSON string");
  }
});
