// `endpoint` is the host of every request, `apiKey` is the api-key header, `apiVersion` is appended
// to every URL, and `fetch` sees every request. Without `client` or `azure`, open() refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AzureAISearchMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { azureSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./connection.ts";

test("every request carries the key and the pinned api-version, through the given fetch", async () => {
  const azure = azureSearchStandIn();
  const sent = await withGlobalFetch(azure.fetch, () => main("test-admin-key"));

  assert.deepEqual(sent, azure.seen.map((request) => `${request.method} ${request.url}`), "the custom fetch saw every request");
  assert.equal(sent[0], "PUT https://my-service.search.windows.net/indexes('omega-memory-records')?api-version=2025-09-01");
  assert.ok(azure.seen.every((request) => request.url.endsWith("api-version=2025-09-01")));
  assert.ok(azure.seen.every((request) => request.headers["api-key"] === "test-admin-key"));
});

test("without apiVersion the store sends 2024-07-01", async () => {
  const azure = azureSearchStandIn();
  await withGlobalFetch(azure.fetch, async () => {
    const store = await AzureAISearchMemoryStore.open({ azure: { endpoint: "https://my-service.search.windows.net", apiKey: "k" } });
    await store.close();
  });
  assert.ok(azure.seen.every((request) => request.url.endsWith("api-version=2024-07-01")));
});

test("open() refuses when there is neither client nor azure", async () => {
  await assert.rejects(AzureAISearchMemoryStore.open({}), /needs a transport: pass `client`/);
});
