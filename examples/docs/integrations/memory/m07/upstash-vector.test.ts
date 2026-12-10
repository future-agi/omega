// The Upstash Vector example runs against the in-process Upstash index emulator kept beside
// the driver (its source, packages/memory/src/backends; tests only, never built into dist or exported). The store's real fetch client builds
// every request; `serve` routes them to the emulator. No request leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, UpstashVectorMemoryStore } from "@omega/memory";
import { createFakeUpstashVectorIndex } from "../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { main } from "./upstash-vector.ts";
import { withEnv, withServed } from "./wire.ts";
import { pageOutputAfter } from "../live-output.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";
const ENV = { UPSTASH_VECTOR_REST_URL: INDEX_URL, UPSTASH_VECTOR_REST_TOKEN: "docs-example-token" };

test("the example recalls the invoice rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const { result: hits, calls } = await withEnv(ENV, () =>
    withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), () => main())
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/upstash-vector.md", "examples/docs/integrations/memory/m07/upstash-vector.ts"), "prints what the page shows");
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.equal(`${calls[0]!.method} ${calls[0]!.path}`, "GET /info");
  for (const call of calls) assert.equal(call.headers.authorization, "Bearer docs-example-token");
  const rows = [...index.namespace("omega_memory_records").values()];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(row.vector, [1, 0, 0, 0], "a record row carries a constant placeholder vector");
    const text = String(row.metadata?.record);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record rides as its exact JSON text");
  }
});

test("missing variables stop the example before any request", async () => {
  await assert.rejects(
    withEnv({ UPSTASH_VECTOR_REST_URL: "", UPSTASH_VECTOR_REST_TOKEN: "" }, () => main()),
    /Set UPSTASH_VECTOR_REST_URL and UPSTASH_VECTOR_REST_TOKEN/
  );
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const { result: hits } = await withEnv(ENV, () =>
    withServed(INDEX_URL, (method, path, body) => index.client.request(method, path, body), () => main())
  );
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const store = await UpstashVectorMemoryStore.open({ client: createFakeUpstashVectorIndex({ dimension: 4 }).client });
  const described = store.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
});
