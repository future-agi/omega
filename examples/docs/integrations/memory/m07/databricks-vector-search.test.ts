// The Databricks example runs against the in-process Vector Search emulator that ships beside the
// driver (built into packages/memory/dist, not exported), with both indexes provisioned. The
// store's real fetch client builds every request; `serve` routes them to the emulator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabricksVectorSearchMemoryStore, InMemoryMemoryStore } from "@omega/memory";
import { DATABRICKS_URL, RECORDS_INDEX, VECTORS_INDEX, databricksWorkspace } from "./databricks-indexes.ts";
import { main } from "./databricks-vector-search.ts";
import { jsonField, withEnv, withServed } from "./wire.ts";
import { pageOutputAfter } from "../live-output.ts";

const ENV = {
  DATABRICKS_WORKSPACE_URL: DATABRICKS_URL,
  DATABRICKS_TOKEN: "docs-example-token",
  DATABRICKS_RECORDS_INDEX: RECORDS_INDEX,
  DATABRICKS_VECTORS_INDEX: VECTORS_INDEX
};

test("the example recalls the invoice rule from the records index", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const workspace = databricksWorkspace();
  const { result: hits, calls } = await withEnv(ENV, () =>
    withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () => main())
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/databricks-vector-search.md", "examples/docs/integrations/memory/m07/databricks-vector-search.ts"), "prints what the page shows");
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(calls.slice(0, 2).map((call) => `${call.method} ${call.path}`), [
    `GET /api/2.0/vector-search/indexes/${RECORDS_INDEX}`,
    `GET /api/2.0/vector-search/indexes/${VECTORS_INDEX}`
  ]);
  for (const call of calls) assert.equal(call.headers.authorization, "Bearer docs-example-token");
  const upserts = calls.filter((call) => call.path.endsWith("/upsert-data"));
  assert.equal(upserts.length, 2);
  for (const call of upserts) {
    const inputs = (call.body as { inputs_json: unknown }).inputs_json;
    assert.equal(typeof inputs, "string", "inputs_json is a JSON string, not an array");
    const [row] = jsonField(inputs) as { record: string; embedding: number[] }[];
    assert.deepEqual(row!.embedding, [1, 0], "a record row carries a constant placeholder vector");
    assert.equal(row!.record, JSON.stringify(JSON.parse(row!.record)), "the record rides as its exact JSON text");
  }
});

test("missing variables stop the example before any request", async () => {
  const empty = { DATABRICKS_WORKSPACE_URL: "", DATABRICKS_TOKEN: "", DATABRICKS_RECORDS_INDEX: "", DATABRICKS_VECTORS_INDEX: "" };
  await assert.rejects(withEnv(empty, () => main()), /Set DATABRICKS_WORKSPACE_URL, DATABRICKS_TOKEN and both index names/);
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const workspace = databricksWorkspace();
  const { result: hits } = await withEnv(ENV, () =>
    withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () => main())
  );
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const store = await DatabricksVectorSearchMemoryStore.open({ client: databricksWorkspace(), recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
  const described = store.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
});
