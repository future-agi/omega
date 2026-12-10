// Every request goes through the injected client: each carries the bearer token and none carries an
// api-key header. A client whose request throws makes the store's call fail with that error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AzureAISearchMemoryStore } from "@omega/memory";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { azureSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./client.ts";

test("the injected client carries every request", async () => {
  const azure = azureSearchStandIn();
  const listed = await withGlobalFetch(azure.fetch, () => main(async () => "token-for-tests"));

  assert.deepEqual(listed, ["Keep all receipts."]);
  assert.ok(azure.seen.length >= 4);
  assert.ok(azure.seen.every((request) => request.headers.authorization === "Bearer token-for-tests"));
  assert.ok(azure.seen.every((request) => request.headers["api-key"] === undefined));
});

test("an error from the client fails the store call", async () => {
  const client = { request: async () => { throw new Error("403 from the service"); } };
  await assert.rejects(AzureAISearchMemoryStore.open({ client }), /403 from the service/);
});
