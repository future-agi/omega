// In `ann` mode, indexVectors() also writes each embedding into the graph's vector index, and a
// search asks that index for `annLimit` candidates before scoring them from the exact vectors.
// `ann` without vectorDimensions is refused at open, and in `exact` mode the index is never used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NEPTUNE_ANALYTICS_STATEMENTS, NeptuneAnalyticsMemoryStore } from "@omega/memory";
import { conceptEmbedder } from "../../stand-ins-embedder.ts";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { TEST_AWS, neptuneAnalyticsStandIn } from "../../stand-ins-saas.ts";
import { main } from "./ann.ts";

const ENDPOINT = "https://g-0123456789.us-east-1.neptune-graph.amazonaws.com";
const neptuneAnalytics = { graphIdentifier: "g-0123456789", region: "us-east-1", credentials: TEST_AWS };

test("ann mode writes the native index and asks it for annLimit candidates", async () => {
  const graph = neptuneAnalyticsStandIn(ENDPOINT, { vectorDimension: 3 });
  const result = await withGlobalFetch(graph.fetch, () => main(conceptEmbedder(), neptuneAnalytics));

  assert.deepEqual(result, { mode: "ann", hits: ["Invoices above 50,000 USD need a second signature."] });
  const statements = graph.transport.calls.map((call) => call.query);
  assert.ok(statements.includes(NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors));
  const topK = graph.transport.calls.find((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding);
  assert.equal(topK?.parameters?.topK, 16);
});

test("ann without vectorDimensions is refused before any request", async () => {
  const graph = neptuneAnalyticsStandIn(ENDPOINT, { vectorDimension: 3 });
  await withGlobalFetch(graph.fetch, () =>
    assert.rejects(NeptuneAnalyticsMemoryStore.open({ neptuneAnalytics, retrievalMode: "ann" }), /ann mode needs vectorDimensions/)
  );
  assert.equal(graph.seen.length, 0);
});

test("exact mode never touches the vector index", async () => {
  const graph = neptuneAnalyticsStandIn(ENDPOINT);
  await withGlobalFetch(graph.fetch, async () => {
    const store = await NeptuneAnalyticsMemoryStore.open({ neptuneAnalytics, embedder: conceptEmbedder() });
    await store.put({ scope: "global", content: "Invoices need a second signature.", tags: [], importance: 0.5 });
    await store.indexVectors();
    await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  });
  const statements = graph.transport.calls.map((call) => call.query);
  assert.ok(!statements.includes(NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors));
  assert.ok(!statements.includes(NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding));
});
